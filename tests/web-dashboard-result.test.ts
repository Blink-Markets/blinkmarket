import { test } from "node:test";
import assert from "node:assert/strict";
import { markDots } from "../apps/web/content/agent-mark.ts";
import { closeWords, dayWords, entryWords, priceWords, resultSeries, timeWords, type PositionRow } from "../apps/web/content/agent-view.ts";
import { scaleTicks, tickWords, timeLabels } from "../apps/web/content/chart-scale.ts";

// The pure parts of the agent dashboard's cards: the line of the trading result, its scale, the words for a close time
// and the mark drawn from an address. The page itself is exercised in tests/browser/dashboard*.spec.ts.

const row = (marketId: string, o: Partial<PositionRow> = {}): PositionRow => ({
  marketId, href: null, title: `Question ${marketId}`, state: "Final · YES", status: "finished", yes: "0", no: "0", amount: "0",
  entry: { cost: "0", fees: "0", yesPrice: null, noPrice: null }, result: "1000000", closeAt: 1_000, ...o,
});

test("the line adds the results up by market close, and markets that close in the same second are one step", () => {
  const series = resultSeries([
    row("3", { closeAt: 300, result: "-5" }),
    row("1", { closeAt: 100, result: "10" }),
    row("2", { closeAt: 200, result: "4" }),
    row("4", { closeAt: 200, result: "-1", status: "claim" }),
  ]);
  assert.deepEqual(series.steps, [
    { at: 100, total: "10", change: "10", markets: 1, title: "Question 1" },
    { at: 200, total: "13", change: "3", markets: 2, title: "Question 2" },
    { at: 300, total: "8", change: "-5", markets: 1, title: "Question 3" },
  ]);
  assert.deepEqual([series.total, series.counted, series.gains, series.uncounted], ["8", 4, 2, 0]);
});

test("a final market without a known entry or close time is not in the line, and is said to be not counted", () => {
  const series = resultSeries([
    row("1", { closeAt: 100, result: "10" }),
    row("2", { closeAt: 200, result: null, entry: null }),
    row("3", { closeAt: null, result: "7" }),
    // Not final: neither counted nor missing.
    row("4", { closeAt: 50, status: "open", result: null }),
    row("5", { closeAt: 60, status: "waiting", result: null }),
  ]);
  assert.deepEqual(series.steps.map((s) => s.at), [100]);
  assert.deepEqual([series.total, series.counted, series.uncounted], ["10", 1, 2]);
});

test("a range takes the markets that closed from its start on, and starts again at zero", () => {
  const rows = [row("1", { closeAt: 100, result: "10" }), row("2", { closeAt: 200, result: "-3" }), row("3", { closeAt: 300, result: "1" })];
  const series = resultSeries(rows, 200);
  assert.deepEqual(series.steps.map((s) => [s.at, s.total]), [[200, "-3"], [300, "-2"]]);
  assert.equal(series.total, "-2");
  assert.deepEqual([series.counted, series.gains, series.uncounted], [2, 1, 0]);
  const none = resultSeries(rows, 301);
  assert.deepEqual([none.steps, none.total, none.counted], [[], "0", 0]);
});

test("one final market, and markets that all close at one time, are one step", () => {
  assert.equal(resultSeries([row("1")]).steps.length, 1);
  const together = resultSeries([row("1", { result: "2" }), row("2", { result: "3" }), row("3", { result: "-9" })]);
  assert.deepEqual(together.steps, [{ at: 1_000, total: "-4", change: "-4", markets: 3, title: "Question 1" }]);
});

test("amounts of 18 decimals add up exactly, however large or small", () => {
  const large = 123_456_789n * 10n ** 18n;
  const series = resultSeries([row("1", { closeAt: 1, result: large.toString() }), row("2", { closeAt: 2, result: "1" }), row("3", { closeAt: 3, result: (-large).toString() })]);
  assert.deepEqual(series.steps.map((s) => s.total), [large.toString(), (large + 1n).toString(), "1"]);
  assert.equal(series.total, "1");
});

test("the scale has few ticks, holds zero and every value, also when all of them are zero", () => {
  for (const [low, high] of [[0, 0], [-3.7, 9.1], [-1e-12, 0], [0, 123_456_789], [-5, -2], [0.001, 0.0011]] as const) {
    const { min, max, ticks } = scaleTicks(low, high);
    assert.ok(min <= Math.min(0, low) && max >= Math.max(0, high) && max > min, `${low} ${high}`);
    assert.ok(ticks.length >= 2 && ticks.length <= 6, `${low} ${high}: ${ticks}`);
    assert.ok(ticks.includes(0), `${ticks}`);
  }
  assert.deepEqual(scaleTicks(-3.7, 9.1).ticks, [-5, 0, 5, 10]);
  assert.deepEqual([0, 8, -4, 2.5, 12_000_000, -1500, 2e-12].map(tickWords), ["0", "8", "−4", "2.5", "12M", "−1.5K", "2e-12"]);
});

test("a close is worded from when the page read, and by its day once it has passed", () => {
  const at = Date.UTC(2026, 11, 29, 12, 14) / 1000;
  assert.deepEqual(
    [59, 60 * 59, 3600, 7 * 3600 + 100, 86_399, 86_400, 16 * 86_400].map((left) => closeWords(at, at - left)),
    ["closes in 1 min", "closes in 59 min", "closes in 1 h", "closes in 7 h", "closes in 24 h", "closes in 1 d", "closes in 16 d"],
  );
  assert.deepEqual([closeWords(at, at), closeWords(at, at + 5)], ["closed 29 Dec", "closed 29 Dec"]);
  assert.equal(dayWords(at), "29 Dec");
});

/** The last second a Date holds, the one after it, and the first of the year 10000, which has no four-digit form. */
const LAST_DATE = 8_640_000_000_000;
const UNWRITABLE = [LAST_DATE + 1, LAST_DATE, Date.UTC(9999, 11, 31, 23, 59, 59) / 1000 + 1, Number.MAX_SAFE_INTEGER];

test("a time that no date can write is said to be not available", () => {
  for (const at of UNWRITABLE) {
    assert.deepEqual([timeWords(at), dayWords(at), closeWords(at, 1_000)], ["Not available", "Not available", "close time not available"], `${at}`);
  }
  assert.equal(dayWords(UNWRITABLE[2]! - 1), "31 Dec");
});

test("a final market whose close no date can write is not in the line, and is said to be not counted", () => {
  for (const closeAt of UNWRITABLE) {
    const series = resultSeries([row("1", { closeAt: 100, result: "10" }), row("2", { closeAt, result: "7" })]);
    assert.deepEqual(series.steps.map((s) => s.at), [100], `${closeAt}`);
    assert.deepEqual([series.total, series.counted, series.gains, series.uncounted], ["10", 1, 1, 1], `${closeAt}`);
  }
});

test("the mark is drawn from the address alone: the same for the same address, mirrored, in two colours", () => {
  const address = "0x3e8490269696839349b989f72e8debc0a56f715e";
  const dots = markDots(address);
  assert.equal(dots.length, 36);
  assert.deepEqual(markDots(address.toUpperCase().replace("0X", "0x")), dots);
  assert.notDeepEqual(markDots(`0x${"0".repeat(40)}`), dots);
  for (const dot of dots) {
    assert.ok(dot.x >= 8 && dot.x <= 68 && dot.y >= 8 && dot.y <= 68 && dot.r >= 1.4 && dot.r <= 6, JSON.stringify(dot));
    assert.ok(dots.some((other) => other.x === 76 - dot.x && other.y === dot.y && other.r === dot.r && other.warm === dot.warm), "mirrored");
  }
  assert.ok(dots.some((dot) => dot.warm) && dots.some((dot) => !dot.warm));
});

test("a price is shown to at most three decimals, and never rounded to nothing or to a whole token", () => {
  const busd = { symbol: "bUSD", decimals: 6 };
  const of = (price: string) => priceWords(price, busd);
  assert.deepEqual(
    ["643333", "643500", "310000", "500000", "1000", "500", "499", "1", "999499", "999500", "999999"].map(of),
    ["0.643", "0.644", "0.31", "0.5", "0.001", "0.001", "<0.001", "<0.001", "0.999", ">0.999", ">0.999"],
  );
  assert.equal(priceWords("123456789000000000", { symbol: "tvUSDC", decimals: 18 }), "0.123");
  assert.equal(entryWords({ cost: "0", fees: "0", yesPrice: "643333", noPrice: "310000" }, busd), "YES 0.643, NO 0.31");
  assert.equal(entryWords({ cost: "0", fees: "0", yesPrice: null, noPrice: "433333" }, busd), "0.433");
});

test("the times under the line carry the date once it spans two days, and never touch", () => {
  const at = (day: number, hour: number) => Date.UTC(2026, 11, day, hour) / 1000;
  const words = (start: number, end: number, room: number) => timeLabels(start, end, room).map((label) => label.words);
  assert.deepEqual(words(at(28, 2), at(28, 22), 500), ["04:00", "08:00", "12:00", "16:00", "20:00"]);
  assert.deepEqual(words(at(28, 12), at(29, 12), 500), ["28 Dec 14:24", "28 Dec 19:12", "29 Dec 00:00", "29 Dec 04:48", "29 Dec 09:36"]);
  assert.deepEqual(words(at(1, 0), at(31, 0), 500), ["4 Dec", "10 Dec", "16 Dec", "22 Dec", "28 Dec"]);
  for (const [start, end] of [[at(28, 2), at(28, 22)], [at(28, 12), at(29, 12)], [at(1, 0), at(31, 0)], [at(27, 0), at(29, 0)]] as const) {
    for (const room of [60, 200, 280, 340, 500, 900]) {
      const labels = timeLabels(start, end, room);
      assert.ok(labels.length >= 1 && labels.length <= 5, `${room}`);
      // Centred a slot apart: the widest, at 6.6px a character, leaves a space in its slot.
      if (labels.length > 1) assert.ok(Math.max(...labels.map((label) => label.words.length)) * 6.6 + 12 <= room / labels.length, `${start} ${end} ${room}`);
      assert.equal(new Set(labels.map((label) => label.words)).size, labels.length, `${room}: ${labels.map((label) => label.words)}`);
    }
  }
});
