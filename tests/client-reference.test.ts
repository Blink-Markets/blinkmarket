import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMarketReference, referenceIsPast } from "../packages/client/src/index.ts";

const head = { block: 100n, timestamp: 1_700_000_000n };

test("a missing reference is not past", () => {
  assert.equal(referenceIsPast(undefined, head), false);
});

test("a block at or before the head is past and a later block is not", () => {
  assert.equal(referenceIsPast({ block: "99" }, head), true);
  assert.equal(referenceIsPast({ block: "100" }, head), true);
  assert.equal(referenceIsPast({ block: "101" }, head), false);
});

test("a time at or before the head is past and a later time is not", () => {
  assert.equal(referenceIsPast({ time: 1_699_999_999 }, head), true);
  assert.equal(referenceIsPast({ time: 1_700_000_000 }, head), true);
  assert.equal(referenceIsPast({ time: 1_700_000_001 }, head), false);
});

test("either set field at or before the head makes the reference past", () => {
  assert.equal(referenceIsPast({ block: "100", time: 1_700_000_001 }, head), true);
  assert.equal(referenceIsPast({ block: "101", time: 1_700_000_000 }, head), true);
  assert.equal(referenceIsPast({ block: "101", time: 1_700_000_001 }, head), false);
});

test("parseMarketReference reads the shapes the market spec allows", () => {
  assert.deepEqual(parseMarketReference(undefined), { ok: true, reference: undefined });
  assert.deepEqual(parseMarketReference({ block: "5" }), { ok: true, reference: { block: "5" } });
  assert.deepEqual(parseMarketReference({ time: 7 }), { ok: true, reference: { time: 7 } });
  assert.deepEqual(parseMarketReference({ block: "5", time: 7 }), { ok: true, reference: { block: "5", time: 7 } });
  const top = (2n ** 256n - 1n).toString();
  assert.deepEqual(parseMarketReference({ block: top }), { ok: true, reference: { block: top } });
});

test("parseMarketReference refuses what the market spec refuses", () => {
  for (const bad of [{}, { block: "abc" }, { block: "-1" }, { block: (2n ** 256n).toString() }, { time: 0 }, { time: 1.5 }, { time: "7" }, { block: "1", extra: 1 }, null, "5", 5, []])
    assert.equal(parseMarketReference(bad).ok, false, JSON.stringify(bad));
});
