// The value axis of the dashboard's chart. These numbers only place pixels and label grid lines: amounts that are
// shown as such are worked out in whole base units.

/** At most five intervals of a round size that hold zero and every value from `low` to `high`. */
export function scaleTicks(low: number, high: number): { min: number; max: number; ticks: number[] } {
  const bottom = Math.min(0, low);
  const top = Math.max(0, high);
  const span = top - bottom || 1;
  const power = 10 ** Math.floor(Math.log10(span / 4));
  const step = power * [1, 2, 2.5, 5, 10].find((size) => power * size >= span / 4)!;
  const first = Math.floor(bottom / step);
  // With nothing above or below zero the scale still has one interval.
  const last = Math.max(Math.ceil(top / step), first + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, i) => Number(((first + i) * step).toPrecision(12)));
  return { min: ticks[0]!, max: ticks.at(-1)!, ticks };
}

const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const plain = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 });

/** A grid line's value in few characters. */
export function tickWords(value: number): string {
  const size = Math.abs(value);
  const words = size === 0 ? "0" : size >= 1000 ? short.format(size) : size < 0.001 ? size.toExponential() : plain.format(size);
  return value < 0 ? `−${words}` : words;
}
