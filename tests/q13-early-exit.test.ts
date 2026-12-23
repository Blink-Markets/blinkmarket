import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("the early-exit criteria are the registered ones", () => {
  const bytes = readFileSync("scripts/q13/early-exit/criteria.json");
  assert.equal(createHash("sha256").update(bytes).digest("hex"), readFileSync("scripts/q13/early-exit/criteria.sha256", "utf8").trim());
  assert.deepEqual(Object.keys(JSON.parse(bytes.toString()).strategies), ["T-2", "T-13b", "T-29", "T-50", "T-52", "T-53"]);
});
