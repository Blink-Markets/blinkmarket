// The exact engine: the same bounty formulas as the integer engine (bounty.ts) evaluated on exact rationals, with no
// rounding. A call still names its rounding site and direction, and the exact algebra refuses a direction that differs
// from the site's table, so the two engines cannot drift apart in structure. Inputs (requests, reports, bands, times)
// are the same integers; every derived amount is a `Rational`.

import { Overflow, add256 } from "./arith.ts";
import { Rational } from "./rational.ts";
import { ROUNDING_SITES, BountyEngine, ShareLedger, type Algebra, type BountyEnvironment, type BountyParams, type EngineOptions, type Ledger, type RoundingSite } from "./bounty.ts";
import { ShadowMismatch } from "./errors.ts";
import type { Rounding } from "./arith.ts";

/** Exact rational arithmetic with the same revert points: a result below zero is an `Overflow`, as in the contracts. */
export class ExactAlgebra implements Algebra<Rational> {
  readonly kind = "exact";

  int(value: bigint): Rational {
    return Rational.of(add256(value, 0n)); // an input must still be a uint256
  }
  add(a: Rational, b: Rational): Rational {
    return a.add(b);
  }
  sub(a: Rational, b: Rational): Rational {
    const difference = a.sub(b);
    if (difference.lt(Rational.ZERO)) throw new Overflow(`${a.toString()} - ${b.toString()} is below zero`);
    return difference;
  }
  mul(a: Rational, b: Rational): Rational {
    return a.mul(b);
  }
  /** The exact quotient a * b / c; the direction only has to match the site, because nothing is rounded. */
  mulDiv(a: Rational, b: Rational, c: Rational, direction: Rounding, site: RoundingSite): Rational {
    const declared = ROUNDING_SITES[site].direction;
    if (declared !== direction) throw new ShadowMismatch(`${site} rounds ${declared} (spec ${ROUNDING_SITES[site].spec}), called with ${direction}`);
    return a.mul(b).div(c);
  }
  cmp(a: Rational, b: Rational): -1 | 0 | 1 {
    return a.compare(b);
  }
  rational(a: Rational): Rational {
    return a;
  }
}

/** The exact engine's ledger. */
export class ExactShareLedger extends ShareLedger<Rational> {
  constructor(algebra: Algebra<Rational> = new ExactAlgebra()) {
    super(algebra);
  }
}

/** The exact engine: every amount is the rational value of its formula (plan section 2.3). */
export class ExactBounty extends BountyEngine<Rational> {
  constructor(params: BountyParams, env: BountyEnvironment, options: Omit<EngineOptions<Rational>, "ledger"> & { ledger: Ledger<Rational> }) {
    super(new ExactAlgebra(), params, env, options);
  }
}
