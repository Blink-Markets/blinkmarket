// A seeded pseudo-random generator for the Q13 scenario generator: small-state SFC32 on 32-bit words, started from a
// 64-bit SplitMix of the seed. Every scenario draws from its own stream, derived from the run's seed and the scenario's
// index, so that one scenario can be replayed alone. It is not for any secret: it only has to be reproducible and even.

const MASK32 = 0xffff_ffffn;
const MASK64 = (1n << 64n) - 1n;

function splitmix64(state: bigint): { next: bigint; value: bigint } {
  const next = (state + 0x9e37_79b9_7f4a_7c15n) & MASK64;
  let z = next;
  z = ((z ^ (z >> 30n)) * 0xbf58_476d_1ce4_e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d0_49bb_1331_11ebn) & MASK64;
  return { next, value: z ^ (z >> 31n) };
}

/** A stable 64-bit hash of a seed and a label, for forks and for the per-scenario seeds. */
function mix(seed: bigint, label: bigint): bigint {
  let state = (seed ^ (label * 0xff51_afd7_ed55_8ccdn)) & MASK64;
  for (let i = 0; i < 3; i++) state = splitmix64(state).next ^ (state >> 7n);
  return splitmix64(state).value;
}

function labelHash(label: string | number): bigint {
  if (typeof label === "number") return BigInt(label) + 1n;
  let h = 0xcbf2_9ce4_8422_2325n;
  for (let i = 0; i < label.length; i++) h = ((h ^ BigInt(label.charCodeAt(i))) * 0x100_0000_01b3n) & MASK64;
  return h;
}

/** The seed of scenario `index` of a run with seed `runSeed`: a scenario depends on nothing but these two. */
export function scenarioSeed(runSeed: bigint, index: number): bigint {
  return mix(runSeed & MASK64, BigInt(index) + 0x5851_f42dn);
}

export class Prng {
  private a = 0;
  private b = 0;
  private c = 0;
  private d = 0;
  private readonly seed: bigint;

  constructor(seed: bigint) {
    this.seed = seed & MASK64;
    let state = this.seed;
    const words: number[] = [];
    for (let i = 0; i < 2; i++) {
      const out = splitmix64(state);
      state = out.next;
      words.push(Number(out.value & MASK32), Number((out.value >> 32n) & MASK32));
    }
    [this.a, this.b, this.c, this.d] = words as [number, number, number, number];
    for (let i = 0; i < 15; i++) this.nextUint(); // SFC32 is warmed up before its first use
  }

  /** The next 32-bit word, as a number in [0, 2^32). */
  nextUint(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** An integer in [0, n), without modulo bias; n is an integer from 1 to 2^32. */
  below(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new RangeError(`below(${n}): n must be an integer from 1 to 2^32`);
    if (n === 1) return 0;
    const limit = 2 ** 32 - (2 ** 32 % n);
    let x = this.nextUint();
    while (x >= limit) x = this.nextUint();
    return x % n;
  }

  /** A bigint in [0, n), without modulo bias. */
  bigBelow(n: bigint): bigint {
    if (n <= 0n) throw new RangeError(`bigBelow(${n}): n must be positive`);
    if (n === 1n) return 0n;
    if (n <= 2n ** 32n) return BigInt(this.below(Number(n)));
    const bits = (n - 1n).toString(2).length;
    const words = Math.ceil(bits / 32);
    const mask = (1n << BigInt(bits)) - 1n;
    for (;;) {
      let v = 0n;
      for (let i = 0; i < words; i++) v = (v << 32n) | BigInt(this.nextUint());
      v &= mask;
      if (v < n) return v;
    }
  }

  /** A bigint in [low, high], both ends included. */
  between(low: bigint, high: bigint): bigint {
    if (high < low) throw new RangeError(`between(${low}, ${high}): the range is empty`);
    return low + this.bigBelow(high - low + 1n);
  }

  /** True with probability numerator / denominator. */
  chance(numerator: number, denominator: number): boolean {
    return this.below(denominator) < numerator;
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.below(items.length)];
    if (item === undefined) throw new RangeError("pick from an empty list");
    return item;
  }

  /** An independent stream named by `label`: it depends on the seed and the label only, never on how much was drawn. */
  fork(label: string | number): Prng {
    return new Prng(mix(this.seed, labelHash(label)));
  }
}
