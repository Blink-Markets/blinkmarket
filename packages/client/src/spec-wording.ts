import type { MarketSpecV02 } from "@blink/schemas";

/** The parts of a spec that state its threshold. */
export type SpecTextField = "title" | "question" | "resolution.yes" | "resolution.no";
/** One threshold that some texts count as YES (`inclusive`) and others do not (`strict`). */
export type ThresholdConflict = { threshold: number; inclusive: SpecTextField[]; strict: SpecTextField[] };

type Bound = { threshold: number; up: boolean; inclusive: boolean };

const UP = "greater than|more than|higher than|larger than|above|over|(?:exceed|surpass)(?:e?s|ed|ing)?";
const DOWN = "less than|fewer than|lower than|smaller than|below|under";
/** What makes the comparison after it inclusive: "at or above", "equal to or above", "meets or exceeds". */
const EQUAL_OR = "(?:at|equal(?:s|\\s+to)?|(?:meet|hit|match|reach|tie)(?:e?s)?)\\s*(?:or|/)\\s*(?:is\\s+)?";
const OR_EQUAL = "\\s*(?:or|/)\\s*equal(?:\\s+to)?";
/** 47000, 47,000.5, 7.3e-7, each with an optional currency before it and an optional scale after it. */
const NUMBER =
  "(?:the\\s+)?(?:usd?\\s*)?(?<currency>[$€£¥])?\\s*(?<number>-?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?(?:e[-+]?\\d+)?)" +
  "(?:\\s*(?<scale>thousand|million|billion|trillion)\\b|(?<letter>[kmbt])\\b)?";
/** A period after a number: "3 days", "3 full days". */
const PERIOD = "\\s*(?:(?!(?:per|an?|each|every)\\b)[a-z]+\\s+)?(?:second|minute|hour|day|week|month|year|h|hr|d)s?\\b";
// "above 5", "not above 5", ">= 5", "at or above 5", "greater than or equal to 5".
const BEFORE = new RegExp(
  "(?<not>\\b(?:no|not|never)\\s+(?:be\\s+)?|n['’]t\\s+(?:be\\s+)?)?(?:strictly\\s+)?" +
    "(?:(?<![-=])(?<symbol>>=|<=|≥|≤|>|<)|\\b(?<at>at least|at most)" +
    `|\\b(?:(?<or>${EQUAL_OR})|(?<unread>[a-z]+(?:\\s+or|\\s*/)\\s*(?:is\\s+)?))?(?:(?<up>${UP})|(?<down>${DOWN}))\\b(?<equal>${OR_EQUAL})?)\\s*${NUMBER}(?<days>${PERIOD})?`,
  "gi",
);
// "5 or more", "40 percent or less", "5 commits or more", "5 and above"; not the "5 or above" of "below 5 or above 10".
const AFTER = new RegExp(
  `${NUMBER}\\s*(?:%|[a-z]+)?\\s+(?:or|and)\\s+(?:(?<up>more|greater|higher|above)|(?<down>less|fewer|lower|below))\\b(?!\\s*(?:than\\s*)?[$€£¥]?\\d)`,
  "gi",
);
// "= 5", "equal to 5", "exactly 5", "at 5": a text that also says what happens at the number itself.
const EXACT = new RegExp(`(?:(?<![<>!=])=|\\b(?:equals?(?:\\s+to)?|exactly|precisely|at|is))\\s*${NUMBER}`, "gi");
// "more than three", "three or more": a number written as a word, one to twelve, read only to leave a bound out. Only
// a word that stands on its own: not the "three" of "twenty-three" or "three hundred".
const WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const WORD = `(?<![-‐‑])\\b(?<word>${WORDS.join("|")})\\b(?![-‐‑])(?!\\s*(?:hundred|thousand|million|billion|trillion)s?\\b)`;
const WORDED = [
  new RegExp(`(?:[<>≥≤]=?|\\b(?<up>at least|at most|${UP}|${DOWN})\\b(?:${OR_EQUAL})?)\\s*(?:the\\s+)?${WORD}(?<days>${PERIOD})?`, "gi"),
  new RegExp(`${WORD}\\s*(?:%|[a-z]+)?\\s+(?:or|and)\\s+(?:more|greater|higher|above|less|fewer|lower|below)\\b`, "gi"),
];
const EXPONENT: Record<string, string> = { thousand: "e3", million: "e6", billion: "e9", trillion: "e12", k: "e3", m: "e6", b: "e9", t: "e12" };

function thresholdOf(groups: Record<string, string | undefined>): number {
  const digits = groups.number!.replaceAll(",", "");
  // A single letter is a scale only on an amount of money ("$47k"): elsewhere "5m" may be metres.
  const scale = groups.scale ?? (groups.currency === undefined ? undefined : groups.letter);
  return Number(scale === undefined || /e/i.test(digits) ? digits : digits + EXPONENT[scale.toLowerCase()]!);
}

/** "over 3 days" and "over three days" are periods, not thresholds. */
const isPeriod = (g: Record<string, string | undefined>) => g.days !== undefined && g.up?.toLowerCase() === "over";

function boundsOf(text: string): Bound[] {
  const bounds: Bound[] = [];
  const unread = new Set<number>();
  for (const { groups } of text.matchAll(BEFORE)) {
    const g = groups!;
    if (isPeriod(g)) continue;
    // "<word> or exceeds 5": the word may include 5 itself, so the text is left out rather than guessed.
    if (g.unread !== undefined) {
      unread.add(thresholdOf(g));
      continue;
    }
    const at = g.at?.toLowerCase();
    const up = g.up !== undefined || at === "at least" || /[>≥]/.test(g.symbol ?? "");
    const inclusive = at !== undefined || g.or !== undefined || g.equal !== undefined || /[=≥≤]/.test(g.symbol ?? "");
    // "not above 5" is "at most 5": the other direction, and the other answer at 5 itself.
    const flip = g.not !== undefined;
    bounds.push({ threshold: thresholdOf(g), up: up !== flip, inclusive: inclusive !== flip });
  }
  for (const { groups } of text.matchAll(AFTER))
    bounds.push({ threshold: thresholdOf(groups!), up: groups!.up !== undefined, inclusive: true });
  // "above 5 or equal to 5" is not strict: a strict wording next to the number itself named apart cannot be read
  // for certain either, and then no bound on that number is.
  const exact = new Set([...text.matchAll(EXACT)].map(({ groups }) => thresholdOf(groups!)));
  for (const b of bounds) if (!b.inclusive && exact.has(b.threshold)) unread.add(b.threshold);
  // "more than three" is not read, so whether another bound of this text on 3 says all it means is not known.
  for (const worded of WORDED)
    for (const { groups } of text.matchAll(worded)) if (!isPeriod(groups!)) unread.add(WORDS.indexOf(groups!.word!.toLowerCase()) + 1);
  return bounds.filter((b) => !unread.has(b.threshold));
}

/**
 * The thresholds at which the texts of a spec give different answers: a title that says "above
 * $47,000" over rules that say ">= 47000" settles exactly 47,000 as YES against its own title. The NO
 * rule is read as the complement of YES. Empty when the texts agree or state no threshold.
 *
 * It reads common English phrasings and symbols only, compares only texts that name the same number in
 * the same direction, and leaves out a text that says both or that it cannot read for certain. So a conflict is worth fixing before the
 * market exists (a spec cannot be changed after), but an empty answer is not proof of a clear spec.
 */
export function findThresholdConflicts(
  spec: Pick<MarketSpecV02, "title" | "question"> & { resolution: Pick<MarketSpecV02["resolution"], "yes" | "no"> },
): ThresholdConflict[] {
  const texts: [SpecTextField, Bound[]][] = [
    ["title", boundsOf(spec.title)],
    ["question", boundsOf(spec.question)],
    ["resolution.yes", boundsOf(spec.resolution.yes)],
    ["resolution.no", boundsOf(spec.resolution.no).map((b) => ({ ...b, up: !b.up, inclusive: !b.inclusive }))],
  ];
  const seen = new Map<string, ThresholdConflict>();
  for (const [field, bounds] of texts)
    for (const { threshold, up, inclusive } of bounds) {
      const same = bounds.filter((b) => b.threshold === threshold && b.up === up);
      if (same.some((b) => b.inclusive !== inclusive)) continue;
      const key = `${up}:${threshold}`;
      const found = seen.get(key) ?? { threshold, inclusive: [], strict: [] };
      seen.set(key, found);
      const fields = inclusive ? found.inclusive : found.strict;
      if (!fields.includes(field)) fields.push(field);
    }
  return [...seen.values()].filter((c) => c.inclusive.length > 0 && c.strict.length > 0);
}
