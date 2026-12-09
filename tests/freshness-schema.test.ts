import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import * as schemas from "../packages/schemas/src/index.ts";
import { FreshnessView, type WindowSummary } from "../packages/schemas/src/forecast-note.ts";
import {
  FRESHNESS_BATCH_MAX_MARKETS,
  FRESHNESS_EVIDENCE_MAX_ENTRIES,
  FRESHNESS_EVIDENCE_MAX_URL_BYTES,
  FreshnessBatchQuery,
  FreshnessQuery,
  FreshnessWindow,
  MarketFreshness,
  MarketFreshnessBatch,
  capWindowEvidence,
} from "../packages/schemas/src/freshness.ts";

const MIB = 1024 * 1024;
const wireBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const urlBytes = (url: string) => new TextEncoder().encode(JSON.stringify(url)).length;

const view = {
  asOf: 1_800_000_000,
  lastAnsweredWindow: 1_799_990_400,
  ageSeconds: 9600,
  windowsBehind: 0,
  level: "CURRENT",
  analysedAt: 1_799_990_400,
  evidenceChangedAt: 1_799_990_000,
  latestWindow: { answers: 3, analysed: 2, carried: 1, noNote: 0, unfetched: 0 },
} as const;
const change = (url: string, observedAt = 1_799_990_000) => ({
  url,
  since: observedAt - 100,
  observedAt,
  witnesses: 1,
});
const summary = (patch: Partial<WindowSummary> = {}): WindowSummary => ({
  scheduledAt: 1_799_990_400,
  answers: 3,
  analysed: 2,
  carried: 1,
  noNote: 0,
  unfetched: 0,
  evidence: [],
  firstChecked: 0,
  ...patch,
});
const windowOf = (patch: Partial<WindowSummary> = {}, consensusBps: number | null = 6200) => ({
  ...summary(patch),
  consensusBps,
  evidenceOmitted: 0,
});

test("FreshnessWindow accepts a WindowSummary plus consensusBps and rejects an unknown key", () => {
  assert.deepEqual(FreshnessWindow.parse(windowOf()), windowOf());
  assert.ok(!FreshnessWindow.safeParse({ ...windowOf(), extra: 1 }).success);
  // Both new fields are required, and the evidence count cannot be negative or fractional.
  const { consensusBps: _c, ...withoutConsensus } = windowOf();
  assert.ok(!FreshnessWindow.safeParse(withoutConsensus).success);
  const { evidenceOmitted: _e, ...withoutOmitted } = windowOf();
  assert.ok(!FreshnessWindow.safeParse(withoutOmitted).success);
  assert.ok(!FreshnessWindow.safeParse({ ...windowOf(), evidenceOmitted: -1 }).success);
  assert.ok(!FreshnessWindow.safeParse({ ...windowOf(), evidenceOmitted: 1.5 }).success);
});

test("consensusBps outside 1..9999 is refused, null is accepted", () => {
  for (const bad of [0, 10_000, -5, 6200.5, Number.NaN])
    assert.ok(!FreshnessWindow.safeParse({ ...windowOf(), consensusBps: bad }).success, String(bad));
  for (const good of [1, 9999, 5000, null])
    assert.ok(FreshnessWindow.safeParse({ ...windowOf(), consensusBps: good }).success, String(good));
});

test("MarketFreshness equals FreshnessView plus marketId and windows", () => {
  assert.deepEqual(
    Object.keys(MarketFreshness.shape).sort(),
    [...Object.keys(FreshnessView.shape), "marketId", "windows"].sort(),
  );
  const body = { ...view, marketId: "7", windows: [windowOf(), windowOf({ scheduledAt: 1_800_076_800 })] };
  assert.deepEqual(MarketFreshness.parse(body), body);
  assert.ok(MarketFreshness.safeParse({ ...body, windows: [] }).success);
  // The market id is a positive uint256 decimal; the view's own fields keep their rules.
  for (const marketId of ["0", "-1", "07", "1.5", "x", 7])
    assert.ok(!MarketFreshness.safeParse({ ...body, marketId }).success, String(marketId));
  assert.ok(!MarketFreshness.safeParse({ ...body, level: "FRESH" }).success);
  assert.ok(!MarketFreshness.safeParse({ ...body, extra: true }).success);
  // The route computes at most 60 deadlines.
  assert.ok(!MarketFreshness.safeParse({ ...body, windows: Array.from({ length: 61 }, () => windowOf()) }).success);
});

test("the batch item is either a freshness or an error, never both", () => {
  const ok = { marketId: "1", freshness: view, consensusBps: 6200 };
  const failed = { marketId: "2", error: "NOT_FOUND" };
  assert.deepEqual(MarketFreshnessBatch.parse({ items: [ok, failed, { marketId: "3", error: "UNAVAILABLE" }] }).items.length, 3);
  assert.ok(MarketFreshnessBatch.safeParse({ items: [{ ...ok, consensusBps: null }] }).success);
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [{ ...ok, error: "NOT_FOUND" }] }).success);
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [{ ...failed, freshness: view, consensusBps: 1 }] }).success);
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [{ marketId: "4" }] }).success);
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [{ ...failed, error: "BOOM" }] }).success);
  // An item carries no windows, so no evidence.
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [{ ...ok, windows: [] }] }).success);
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [{ ...ok, consensusBps: 0 }] }).success);
  assert.ok(!MarketFreshnessBatch.safeParse({ items: [ok], extra: 1 }).success);
  // At most 20 items.
  const many = (n: number) => ({ items: Array.from({ length: n }, (_, i) => ({ ...ok, marketId: String(i + 1) })) });
  assert.ok(MarketFreshnessBatch.safeParse(many(FRESHNESS_BATCH_MAX_MARKETS)).success);
  assert.ok(!MarketFreshnessBatch.safeParse(many(FRESHNESS_BATCH_MAX_MARKETS + 1)).success);
});

test("windows for the batch is 4 or 10 and for the single route 1 to 60", () => {
  assert.equal(FreshnessQuery.parse({}).windows, 30);
  assert.equal(FreshnessQuery.parse({ windows: "1" }).windows, 1);
  assert.equal(FreshnessQuery.parse({ windows: "60" }).windows, 60);
  for (const bad of ["0", "61", "-1", "2.5", "", "abc"])
    assert.ok(!FreshnessQuery.safeParse({ windows: bad }).success, bad);
  assert.ok(!FreshnessQuery.safeParse({ windows: "5", asOf: "1" }).success, "no asOf query");
  assert.ok(!FreshnessQuery.safeParse({ notesPerWindow: "5" }).success, "no notesPerWindow query");

  assert.equal(FreshnessBatchQuery.parse({ ids: "1,2,3" }).windows, 4);
  assert.deepEqual(FreshnessBatchQuery.parse({ ids: "1,2,3" }).ids, ["1", "2", "3"]);
  assert.equal(FreshnessBatchQuery.parse({ ids: "1", windows: "10" }).windows, 10);
  assert.equal(FreshnessBatchQuery.parse({ ids: "1", windows: "4" }).windows, 4);
  for (const bad of ["3", "5", "9", "11", "30", "0", "", "x"])
    assert.ok(!FreshnessBatchQuery.safeParse({ ids: "1", windows: bad }).success, bad);
  // ids: 1 to 20 distinct positive integers.
  const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1).join(",");
  assert.ok(FreshnessBatchQuery.safeParse({ ids: ids(20) }).success);
  for (const bad of [ids(21), "", "1,1", "1,2,1", "0", "1,0", "1,,2", "1,x", " 1", "1.5", "01", "-3"])
    assert.ok(!FreshnessBatchQuery.safeParse({ ids: bad }).success, JSON.stringify(bad));
  assert.ok(!FreshnessBatchQuery.safeParse({}).success, "ids is required");
  assert.ok(!FreshnessBatchQuery.safeParse({ ids: "1", asOf: "1" }).success);
  // The queries can be listed in the OpenAPI document.
  for (const query of [FreshnessQuery, FreshnessBatchQuery])
    for (const field of Object.values(query.shape))
      assert.ok(z.toJSONSchema(field as z.ZodType, { target: "draft-2020-12", io: "input" }));
});

test("the schemas are exported from the package index", () => {
  for (const name of [
    "FreshnessWindow",
    "MarketFreshness",
    "MarketFreshnessBatch",
    "FreshnessQuery",
    "FreshnessBatchQuery",
    "capWindowEvidence",
  ])
    assert.equal(typeof (schemas as Record<string, unknown>)[name], name === "capWindowEvidence" ? "function" : "object", name);
  assert.equal(FRESHNESS_EVIDENCE_MAX_ENTRIES, 5);
  assert.equal(FRESHNESS_EVIDENCE_MAX_URL_BYTES, 8192);
});

test("capWindowEvidence leaves a short list unchanged with evidenceOmitted 0", () => {
  const evidence = [change("https://a.example/1", 30), change("https://a.example/2", 20), change("https://a.example/3", 10)];
  const capped = capWindowEvidence(summary({ evidence }));
  assert.deepEqual(capped.evidence, evidence);
  assert.equal(capped.evidenceOmitted, 0);
  const empty = capWindowEvidence(summary());
  assert.deepEqual(empty.evidence, []);
  assert.equal(empty.evidenceOmitted, 0);
  // The other fields pass through, and a caller's extra fields (the consensus) are kept.
  const withConsensus = capWindowEvidence({ ...summary({ evidence }), consensusBps: 6100 });
  assert.equal(withConsensus.consensusBps, 6100);
  assert.equal(withConsensus.answers, 3);
  // The input is not changed.
  const input = summary({ evidence: Array.from({ length: 9 }, (_, i) => change("https://a.example/" + i, 100 - i)) });
  const before = JSON.stringify(input);
  capWindowEvidence(input);
  assert.equal(JSON.stringify(input), before);
});

test("capWindowEvidence keeps the newest 5 entries and counts the rest in evidenceOmitted", () => {
  // Twelve distinct changed sources, newest first.
  const evidence = Array.from({ length: 12 }, (_, i) => change("https://a.example/" + i, 1000 - i));
  const capped = capWindowEvidence(summary({ evidence }));
  assert.deepEqual(capped.evidence, evidence.slice(0, 5));
  assert.equal(capped.evidenceOmitted, 7);
  // Exactly 5 are all kept.
  const five = capWindowEvidence(summary({ evidence: evidence.slice(0, 5) }));
  assert.equal(five.evidence.length, 5);
  assert.equal(five.evidenceOmitted, 0);
});

test("capWindowEvidence stops at 8,192 bytes of url text, measured as the UTF-8 length of JSON.stringify", () => {
  // Each url is 2,000 ASCII characters: 2,002 bytes with its quotes. Four fit in 8,192 (8,008), a fifth does not.
  const ascii = Array.from({ length: 5 }, (_, i) => change("https://a.example/" + String(i).repeat(1982), 100 - i));
  assert.equal(urlBytes(ascii[0]!.url), 2002);
  const capped = capWindowEvidence(summary({ evidence: ascii }));
  assert.equal(capped.evidence.length, 4);
  assert.equal(capped.evidenceOmitted, 1);
  // Exactly 8,192 bytes is allowed: four urls of 2,046 characters (2,048 bytes each).
  const exact = Array.from({ length: 5 }, (_, i) => change("h".repeat(2046), 100 - i));
  assert.equal(urlBytes(exact[0]!.url) * 4, 8192);
  const atLimit = capWindowEvidence(summary({ evidence: exact }));
  assert.equal(atLimit.evidence.length, 4);
  assert.equal(atLimit.evidenceOmitted, 1);
  // Quotes escape to 2 bytes each, so a url of 1,000 quotes is 2,002 bytes, not 1,000.
  const quotes = Array.from({ length: 5 }, (_, i) => change('"'.repeat(1000), 100 - i));
  assert.equal(urlBytes(quotes[0]!.url), 2002);
  assert.equal(capWindowEvidence(summary({ evidence: quotes })).evidence.length, 4);
  // A lone surrogate escapes to 6 bytes (\ud800), and a 4-byte character stays 4: 1,000 of each.
  const lone = "\ud800".repeat(1000);
  const astral = "\u{1F600}".repeat(1000);
  assert.equal(urlBytes(lone), 6002);
  assert.equal(urlBytes(astral), 4002);
  const mixed = [change(lone, 50), change(astral, 40), change("https://a.example/z", 30)];
  const mixedCapped = capWindowEvidence(summary({ evidence: mixed }));
  // 6,002 + 4,002 is over 8,192, so only the first stays.
  assert.deepEqual(mixedCapped.evidence, [mixed[0]]);
  assert.equal(mixedCapped.evidenceOmitted, 2);
  // The kept entries are a prefix: a short entry after a long one that did not fit is not skipped to.
  const prefix = capWindowEvidence(summary({ evidence: [change("h".repeat(5000), 50), change("h".repeat(5000), 40), change("h", 30)] }));
  assert.equal(prefix.evidence.length, 1);
  assert.equal(prefix.evidenceOmitted, 2);
});

test("capWindowEvidence always keeps the first entry, even when its own url is over the cap", () => {
  for (const [name, unit, bytes] of [
    ["lone surrogates", "\ud800", 12_290],
    ["4-byte characters", "\u{1F600}", 8_194],
  ] as const) {
    const url = unit.repeat(2048);
    assert.equal(urlBytes(url), bytes, name);
    const capped = capWindowEvidence(summary({ evidence: [change(url, 90), change("https://a.example/next", 80)] }));
    assert.equal(capped.evidence.length, 1, name);
    assert.equal(capped.evidence[0]!.url, url, name);
    assert.equal(capped.evidenceOmitted, 1, name);
    // The most a window's evidence can hold is the first entry alone: 12,290 bytes.
    assert.ok(urlBytes(capped.evidence[0]!.url) <= 12_290, name);
  }
  // A lone first entry just over the cap leaves no room for the next one even if that one is tiny.
  const over = capWindowEvidence(summary({ evidence: [change("h".repeat(8200), 90), change("h", 80)] }));
  assert.equal(over.evidence.length, 1);
  assert.equal(over.evidenceOmitted, 1);
});

test("capWindowEvidence does not change evidenceChangedAt", () => {
  const evidence = Array.from({ length: 12 }, (_, i) => change("https://a.example/" + i, 1000 - i));
  const windows = [
    summary({ scheduledAt: 100, evidence: evidence.slice(6) }),
    summary({ scheduledAt: 200, evidence }),
  ];
  const asOf = 1_800_000_000;
  const full = schemas.computeFreshness(windows, asOf);
  const capped = schemas.computeFreshness(windows.map(capWindowEvidence), asOf);
  assert.deepEqual(capped, full);
  assert.equal(full.evidenceChangedAt, 1000);
});

/** Distinct 2,048-character urls made of quotes, lone surrogates and 4-byte characters. */
const hostileUrl = (i: number) => {
  const unit = ['"', "\ud800", "\u{1F600}", "\\"][i % 4]!;
  // 2,048 code points: a distinct tail of digits, the rest the hostile unit (lone surrogates count one each).
  const tail = String(i).padStart(6, "0");
  return unit.repeat(2048 - tail.length) + tail;
};

test("a window of 400 hostile 2,048-character evidence urls, capped and put in a 60-window MarketFreshness, serialises below 1 MiB", () => {
  const evidence = Array.from({ length: 400 }, (_, i) =>
    // Lone surrogates first so the newest (kept) entry is the widest one when escaped.
    change(hostileUrl(i + 1), 100_000 - i),
  );
  assert.equal(new Set(evidence.map((e) => e.url)).size, 400);
  for (const e of evidence) assert.equal([...e.url].length, 2048);
  const widest = Array.from({ length: 400 }, (_, i) => change("\ud800".repeat(2042) + String(i).padStart(6, "0"), 100_000 - i));
  for (const list of [evidence, widest]) {
    const capped = capWindowEvidence(summary({ evidence: list }));
    assert.ok(capped.evidence.length >= 1 && capped.evidence.length <= FRESHNESS_EVIDENCE_MAX_ENTRIES);
    assert.equal(capped.evidence.length + capped.evidenceOmitted, 400);
    const urlText = capped.evidence.reduce((sum, e) => sum + urlBytes(e.url), 0);
    assert.ok(urlText <= 12_290, "at most one over-cap first entry, or at most 8,192 bytes");
    const body = {
      ...view,
      marketId: "7",
      windows: Array.from({ length: 60 }, (_, i) => ({ ...capped, scheduledAt: 1_700_000_000 + i * 86_400, consensusBps: 6200 })),
    };
    assert.deepEqual(MarketFreshness.parse(body), body);
    const size = wireBytes(body);
    assert.ok(size < MIB, `the response is ${size} bytes`);
    // The widest case is about 780 KB; a window of at most 12.9 KB.
    if (list === widest) assert.ok(size > 600_000 && size < 800_000, `the widest response is ${size} bytes`);
  }
});

test("a batch response of 20 items serialises below 16 KiB", () => {
  const biggest = {
    asOf: Number.MAX_SAFE_INTEGER,
    lastAnsweredWindow: Number.MAX_SAFE_INTEGER,
    ageSeconds: Number.MAX_SAFE_INTEGER,
    windowsBehind: 10,
    level: "CURRENT",
    analysedAt: Number.MAX_SAFE_INTEGER,
    evidenceChangedAt: Number.MAX_SAFE_INTEGER,
    latestWindow: {
      answers: Number.MAX_SAFE_INTEGER,
      analysed: Number.MAX_SAFE_INTEGER,
      carried: Number.MAX_SAFE_INTEGER,
      noNote: Number.MAX_SAFE_INTEGER,
      unfetched: Number.MAX_SAFE_INTEGER,
    },
  };
  const body = {
    items: Array.from({ length: 20 }, (_, i) => ({
      marketId: String(2n ** 256n - 1n - BigInt(i)),
      freshness: biggest,
      consensusBps: 9999,
    })),
  };
  assert.deepEqual(MarketFreshnessBatch.parse(body), body);
  const size = wireBytes(body);
  assert.ok(size < 16 * 1024, `the batch is ${size} bytes`);
  // A realistic item is about 450 bytes.
  assert.ok(wireBytes(body.items[0]) < 700);
});
