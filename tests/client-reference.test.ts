import assert from "node:assert/strict";
import { test } from "node:test";
import { referenceIsPast } from "../packages/client/src/index.ts";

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
