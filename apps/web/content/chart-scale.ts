import { dayWords } from "./agent-view.ts";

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

const DAY = 86_400;
/** The width of one character of an axis label (11px monospace). */
export const CHARACTER = 6.6;

/**
 * The times under a line from `start` to `end` (unix seconds, UTC) on `room` pixels, each in the middle of its own slot:
 * by the clock within one day, else by the date, with the clock where two slots would share a day. Fewer where they
 * would touch.
 */
export function timeLabels(start: number, end: number, room: number): { at: number; words: string }[] {
  const oneDay = Math.floor(start / DAY) === Math.floor(end / DAY);
  for (let count = room < 380 ? 3 : 5; ; count--) {
    const slot = (end - start) / count;
    const labels = Array.from({ length: count }, (_, i) => {
      const at = start + slot * (i + 0.5);
      const clock = new Date(at * 1000).toISOString().slice(11, 16);
      return { at, words: oneDay ? clock : slot < DAY ? `${dayWords(at)} ${clock}` : dayWords(at) };
    });
    if (count === 1 || Math.max(...labels.map((label) => label.words.length)) * CHARACTER + 12 <= room / count) return labels;
  }
}
