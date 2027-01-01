import assert from "node:assert/strict";
import { test } from "node:test";
import { findThresholdConflicts } from "../packages/client/src/index.ts";

const spec = (title: string, question: string, yes: string, no: string) => ({ title, question, resolution: { yes, no } });

test("a title that says above while the rules say at or above is a conflict (markets 39 and 40)", () => {
  assert.deepEqual(
    findThresholdConflicts(
      spec(
        "Will Bitcoin be above $47,000 at this market's close, according to the Coinbase BTC-USD spot price?",
        "Will the Coinbase BTC-USD spot price in USD be greater than or equal to 47000 at this market's closeAt (2026-12-28 16:30:00 UTC)?",
        "The first successful response fetched at or after this market's closeAt (within 15 minutes after closeAt) has data.amount, read as a number, >= 47000.",
        "In that response, that value, read as a number, is < 47000.",
      ),
    ),
    [{ threshold: 47000, inclusive: ["question", "resolution.yes", "resolution.no"], strict: ["title"] }],
  );
});

test("the same boundary in other words is no conflict", () => {
  for (const s of [
    spec("At least $47,000?", "greater than or equal to 47000?", ">= 47000", "< 47000"),
    spec("$47k or more?", "at or above 47,000?", "no less than 47000", "below 47000"),
    spec("Above $47,000?", "Does it exceed 47000?", "> 47000", "at most 47000"),
    spec("Above 47000?", "more than 47000?", "higher than 47000", "It is not above 47000."),
    spec("TVL at least $3.917 billion?", "greater than or equal to 3917000000 USD?", "tvl >= 3917000000", "tvl < 3917000000"),
    spec("Below 40 percent?", "below 40%?", "gross margin below 40 percent", "gross margin at least 40 percent"),
    spec("Flux at least 7.3e-7 W/m²?", "greater than or equal to 7.3e-7?", ">= 7.3e-7", "< 7.3e-7"),
    spec("At least 5 and below 10?", "at least 5 and below 10?", ">= 5 and < 10", "below 5 or at least 10"),
  ])
    assert.deepEqual(findThresholdConflicts(s), [], JSON.stringify(s));
});

test("an equality said in any other form is never read as strict", () => {
  const yes = (text: string) => spec("At least $47,000?", "greater than or equal to 47000?", text, "below 47000");
  const no = (text: string) => spec("Above 5?", "above 5?", "above 5", text);
  for (const s of [
    ...["The price meets or exceeds 47000.", "It equals or exceeds 47000.", "It ties or exceeds 47000.", "It is equal or greater than 47000.", "At/above 47000.",
      "value > 47000 or value = 47000", "greater than 47000 or equal to 47000", "above $47,000 (or exactly $47,000)", "It touches or exceeds 47000."].map(yes),
    ...["equal to 5 or below 5", "It equals or is below 5.", "below 5 or exactly 5", "It matches or is under 5."].map(no),
    spec("Will ETH reach or exceed $3,000?", ">= 3000?", ">= 3000", "< 3000"),
    spec("Will BTC drop to $40,000 or below?", "at or below 40000?", "The price is at $40,000 or falls below $40,000.", "> 40000"),
    spec("At least 5 commits in 5 days?", "at least 5?", "5 commits or more over 5 consecutive days", "fewer than 5"),
    spec("At least 24 commits?", "at least 24?", "24 commits or more land over 24h", "fewer than 24"),
  ])
    assert.deepEqual(findThresholdConflicts(s), [], JSON.stringify(s));
  // Read as inclusive, not only left out: a real conflict over a strict rule is still found.
  for (const title of ["Meets or exceeds 10?", "Equal or greater than 10?", "At/above 10?", "10 commits or more?", "10 and above?"])
    assert.deepEqual(findThresholdConflicts(spec(title, "Is it?", "> 10", "<= 10")), [{ threshold: 10, inclusive: ["title"], strict: ["resolution.yes", "resolution.no"] }], title);
});

test("a word that only ends in or, and a rate per day, hide no threshold", () => {
  for (const title of ["Will the painting sell for more than $47,000?", "Will BTC trade for over $47,000?", "Will it earn over $47,000 per day?", "Will it earn over 47000 a day?"])
    assert.deepEqual(
      findThresholdConflicts(spec(title, "Is it?", "price >= 47000", "price < 47000")),
      [{ threshold: 47000, inclusive: ["resolution.yes", "resolution.no"], strict: ["title"] }],
      title,
    );
});

test("a text with a strict and an inclusive bound on one number is left out, also when it names the number apart", () => {
  for (const yes of [
    "The outage lasts for more than 3 hours, confirmed by at least 3 sources.",
    "More than 3 commits by at least 3 authors; exactly 3 commits is not enough.",
    "It touches or exceeds 3 at 3 sites or more.",
    "More than 3 launches at 3 sites or more.",
  ])
    assert.deepEqual(findThresholdConflicts(spec("More than 3?", "more than 3?", yes, "3 or less.")), [], yes);
});

test("a comparison with a number written as a word only withholds that number from its text", () => {
  for (const question of [
    "More than three launches, confirmed by at least 3 sources?",
    "Three or more sources confirm more than 3 launches?",
    "> 3 launches, from >= three sources?",
    "Above 3 launches, from no fewer than the three sources?",
    "More than 3 launches, on below three or more than 3 pads?",
  ]) {
    assert.deepEqual(findThresholdConflicts(spec("More than 3 launches?", question, "It happens.", "It does not.")), [], question);
    assert.deepEqual(findThresholdConflicts(spec("At least 3 launches?", question, "It happens.", "It does not.")), [], question);
  }
  const words = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
  for (const [i, word] of words.entries()) {
    const n = i + 1;
    assert.deepEqual(findThresholdConflicts(spec(`More than ${n}?`, `more than ${word}, at least ${n}?`, "Yes.", "No.")), [], word);
  }
  // It withholds only its own number from its own text: the other texts, and other numbers, are compared.
  assert.deepEqual(
    findThresholdConflicts(spec("More than 3 launches?", "More than three launches?", "At least 3 launches.", "Fewer launches.")),
    [{ threshold: 3, inclusive: ["resolution.yes"], strict: ["title"] }],
  );
  assert.deepEqual(
    findThresholdConflicts(spec("More than 3 launches?", "At least 3 launches, from more than five sources?", "It happens.", "It does not.")),
    [{ threshold: 3, inclusive: ["question"], strict: ["title"] }],
  );
});

test("a word that is part of a larger number, or of a period after over, withholds nothing", () => {
  for (const question of [
    "At least 3 launches, reported by more than three hundred sources?",
    "At least 3 launches, reported by three thousand or more sources?",
    "At least 3 launches, by twenty-three or more teams?",
    "At least 3 launches, from more than three-person teams?",
    "At least 3 launches over three days?",
    "At least 3 launches over three calendar days?",
  ])
    assert.deepEqual(
      findThresholdConflicts(spec("More than 3 launches?", question, "It happens.", "It does not.")),
      [{ threshold: 3, inclusive: ["question"], strict: ["title"] }],
      question,
    );
  // A word on its own is still withheld: over that many of anything but a period, or more than a period of it.
  for (const question of ["At least 3 launches, on over three pads?", "At least 3 launches, on more than three days?", "At least 3 launches, over three per day?"])
    assert.deepEqual(findThresholdConflicts(spec("More than 3 launches?", question, "It happens.", "It does not.")), [], question);
});

test("each field can be the one that disagrees, in both directions", () => {
  const strictOf = (s: ReturnType<typeof spec>) => findThresholdConflicts(s).map((c) => [c.threshold, c.strict, c.inclusive]);
  assert.deepEqual(strictOf(spec("At least 5?", "at least 5?", "> 5", "< 5")), [[5, ["resolution.yes"], ["title", "question", "resolution.no"]]]);
  // A NO rule states the complement: "at or below 5" leaves YES strictly above.
  assert.deepEqual(strictOf(spec("At least 5?", "at least 5?", ">= 5", "at or below 5")), [[5, ["resolution.no"], ["title", "question", "resolution.yes"]]]);
  assert.deepEqual(strictOf(spec("Under 2.50?", "Is it 2.5 or less?", "<= 2.5", "> 2.5")), [[2.5, ["title"], ["question", "resolution.yes", "resolution.no"]]]);
  assert.deepEqual(strictOf(spec("Above $14 billion?", "at least 14000000000?", ">= 14000000000", "< 14000000000"))[0]?.[1], ["title"]);
});

test("numbers that are not the threshold, and words it cannot read, are left alone", () => {
  for (const s of [
    spec("At least 3 commits?", "Will at least 3 commits land over 3 days?", "3 or more commits", "0, 1 or 2 commits"),
    spec("At least 32 quakes of magnitude 2.5 or greater?", "count of magnitude 2.5 or greater, at least 32?", ">= 32", "< 32"),
    spec("Did the company buy Example Corp?", "Did it?", "A filing confirms it.", "No filing confirms it."),
    spec("Will a block >= 100 exist?", "a block >= 100?", "A block >= 100 exists.", "No block >= 100 exists."),
    spec("Outside 5 to 10?", "Is it below 5 or above 10?", "below 5 or above 10", "at least 5 and at most 10"),
  ])
    assert.deepEqual(findThresholdConflicts(s), [], JSON.stringify(s));
});

test("property: every pair of phrasings conflicts exactly when one includes the threshold and the other does not", () => {
  const strict = [(n: string) => `above ${n}`, (n: string) => `more than ${n}`, (n: string) => `> ${n}`, (n: string) => `exceeds $${n}`];
  const inclusive = [(n: string) => `at least ${n}`, (n: string) => `≥ ${n}`, (n: string) => `not below ${n}`, (n: string) => `${n} or higher`, (n: string) => `equal to or above ${n}`];
  const all = [...strict.map((say) => ({ say, strict: true })), ...inclusive.map((say) => ({ say, strict: false }))];
  for (const a of all)
    for (const b of all)
      for (const [x, y] of [["47,000", "47000"], ["0.50", "0.5"], ["1,234,567.8", "1234567.8"]] as const) {
        const s = spec(`Is it ${a.say(x)}?`, "Is it?", `It is ${b.say(y)}.`, "Otherwise.");
        assert.equal(findThresholdConflicts(s).length, a.strict === b.strict ? 0 : 1, JSON.stringify(s));
      }
});
