import { test } from "node:test";
import assert from "node:assert/strict";
import { fillPrice, groupTradeReasoning, tradeReasoningOf } from "../apps/web/lib/api/to-view.ts";
import { FORECAST_NOTE_MAX_SUMMARY_CHARS } from "../packages/schemas/src/index.ts";

// The reader of the trade reasoning agents publish: a note's `tradeTheses` key, or a separate JSON document
// that a note names in `detail`. Its bytes are whatever an agent uploaded.

const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const fill = (o: Record<string, unknown> = {}) => ({ n: 1, side: "YES", priceBps: 7800, tx: tx(1), ...o });
/** A body with the given `tradeTheses`, read. */
const read = (tradeTheses: unknown) => tradeReasoningOf({ schema: "blink.trade-reasoning/0.1", tradeTheses });

test("the shape agents publish is read: maker quotes first, then the taker, the side and the fills", () => {
  const published = {
    takerThesis: "The buyer's view.",
    makerThesis2: "The second quote.",
    makerThesis: "The first quote.",
    takerSide: "YES",
    executedSide: "YES",
    fills: [fill(), fill({ n: 2, priceBps: 8100, tx: tx(2) })],
  };
  assert.deepEqual(read(published), {
    theses: [
      { role: "maker", quote: 1, text: "The first quote." },
      { role: "maker", quote: 2, text: "The second quote." },
      { role: "taker", quote: 1, text: "The buyer's view." },
    ],
    takerSide: "YES",
    fills: [
      { side: "YES", priceBps: 7800, tx: tx(1) },
      { side: "YES", priceBps: 8100, tx: tx(2) },
    ],
  });
  // The reader does not require `schema`.
  assert.deepEqual(tradeReasoningOf({ tradeTheses: published }), read(published));
});

test("thesis keys take a number from 2 to 9, in number order within a role", () => {
  const theses = read({
    takerThesis9: "t9", takerThesis: "t1", makerThesis10: "no", makerThesis1: "no", makerThesis0: "no", MakerThesis: "no",
    makerThesis9: "m9", makerThesis3: "m3", makerThesis: "m1", keeperThesis: "no", makerThesis2x: "no",
  })!.theses;
  assert.deepEqual(theses.map((t) => `${t.role} ${t.quote} ${t.text}`), ["maker 1 m1", "maker 3 m3", "maker 9 m9", "taker 1 t1", "taker 9 t9"]);
});

test("a text is cut at 2,000 code points, and a text nobody could see is dropped, as a summary is", () => {
  const long = "🙂".repeat(FORECAST_NOTE_MAX_SUMMARY_CHARS + 1);
  const [cut, whole] = read({ makerThesis: long, takerThesis: `  ${"x".repeat(FORECAST_NOTE_MAX_SUMMARY_CHARS)}  ` })!.theses;
  assert.equal(cut!.text, `${"🙂".repeat(FORECAST_NOTE_MAX_SUMMARY_CHARS)}…`);
  assert.equal(whole!.text, "x".repeat(FORECAST_NOTE_MAX_SUMMARY_CHARS));
  assert.equal(read({ makerThesis: "  \n\t", takerThesis: "​‮\u0007", takerSide: "YES" }), null);
});

test("a bad fill is dropped, a fill without a transaction is kept, and at most 10 are read", () => {
  const good = fill({ tx: undefined });
  const bad = [
    null, 5, "YES", [], {},
    fill({ side: "yes" }), fill({ side: "MAYBE" }), fill({ side: undefined }),
    fill({ priceBps: 0 }), fill({ priceBps: 10_000 }), fill({ priceBps: 78.5 }), fill({ priceBps: "7800" }), fill({ priceBps: undefined }),
    fill({ tx: "0x12" }), fill({ tx: `${tx(1)}00` }), fill({ tx: "" }), fill({ tx: 7 }), fill({ tx: `javascript:alert(1)` }), fill({ tx: `0x${"g".repeat(64)}` }),
  ];
  assert.deepEqual(read({ fills: [...bad, good, fill({ side: "NO", priceBps: 1, tx: null }), fill({ priceBps: 9999, tx: `0x${"AB".repeat(32)}` })] })!.fills, [
    { side: "YES", priceBps: 7800, tx: null },
    { side: "NO", priceBps: 1, tx: null },
    { side: "YES", priceBps: 9999, tx: `0x${"AB".repeat(32)}` },
  ]);
  assert.equal(read({ fills: bad }), null);
  const many = Array.from({ length: 12 }, (_, i) => fill({ priceBps: i + 1 }));
  assert.deepEqual(read({ fills: many })!.fills.map((f) => f.priceBps), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("a fill's price is written exactly, with at least one decimal", () => {
  for (const [priceBps, shown] of [[5800, "58.0%"], [7825, "78.25%"], [1, "0.01%"], [10, "0.1%"], [9999, "99.99%"], [5000, "50.0%"]] as const)
    assert.equal(fillPrice(priceBps), shown, String(priceBps));
});

test("takerSide is YES or NO, and on its own is nothing to show", () => {
  assert.equal(read({ takerThesis: "t", takerSide: "NO" })!.takerSide, "NO");
  for (const takerSide of ["no", "BOTH", 1, null, ["YES"], undefined]) assert.equal(read({ takerThesis: "t", takerSide })!.takerSide, null, String(takerSide));
  assert.equal(read({ takerSide: "YES", executedSide: "YES" }), null);
});

test("hostile input reads as nothing and never throws", () => {
  for (const body of [undefined, null, 0, "", "tradeTheses", true, [], [{ tradeTheses: { makerThesis: "m" } }], {}, { tradeTheses: null }, { tradeTheses: "m" }, { tradeTheses: [] }, { tradeTheses: {} }])
    assert.equal(tradeReasoningOf(body), null, JSON.stringify(body));
  for (const tradeTheses of [
    { makerThesis: 5, takerThesis: { toString: "x" } }, { makerThesis: ["m"] }, { fills: "none" }, { fills: { length: 3 } }, { fills: null },
  ])
    assert.equal(read(tradeTheses), null, JSON.stringify(tradeTheses));
  // As JSON.parse gives it: these are own keys, and neither names anything.
  assert.equal(tradeReasoningOf(JSON.parse('{"__proto__":{"tradeTheses":{"makerThesis":"m"}}}')), null);
  assert.equal(tradeReasoningOf(JSON.parse('{"tradeTheses":{"__proto__":{"makerThesis":"m"},"constructor":{}}}')), null);
});

test("identical reasoning from several agents is one group with each of them, in the order they come", () => {
  const same = { makerThesis: "Shared.", takerThesis: "Also shared.", takerSide: "YES", fills: [fill()] };
  const [a, b, c] = ["0x" + "a".repeat(40), "0x" + "b".repeat(40), "0x" + "c".repeat(40)];
  const published = [
    { forecaster: a, reasoning: read(same)! },
    { forecaster: b, reasoning: read({ ...same, fills: [fill({ priceBps: 7900 })] })! },
    // The same object written with its keys in another order, and a key that is not shown.
    { forecaster: c, reasoning: read({ fills: [fill()], takerSide: "YES", takerThesis: "Also shared.", makerThesis: "Shared.", executedSide: "NO" })! },
    // The same agent again, as with a daily and a pre-close window of one deadline.
    { forecaster: a, reasoning: read(same)! },
  ];
  const groups = groupTradeReasoning(published);
  assert.deepEqual(groups.map((g) => g.forecasters), [[a, c], [b]]);
  assert.deepEqual(groups[0]!.reasoning, read(same));
  assert.equal(new Set(groups.map((g) => g.key)).size, 2);
  assert.deepEqual(groupTradeReasoning([]), []);
});
