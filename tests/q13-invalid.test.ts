// Q13 for issue #28 item 10 (issue #65 D12): T-50, T-51 and the reruns under the rules with INVALID.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { falseInvalid, rerunT13b, smallestStall, t50 } from "../scripts/q13/invalid/strategies.ts";
import * as t13b from "../scripts/q13/strategies/t-13b.ts";
import { toUnits } from "../scripts/q13/strategies/g1-arena.ts";

test("the T-50 and T-51 criteria are the registered bytes", () => {
  const hash = createHash("sha256").update(readFileSync("scripts/q13/invalid/criteria.json")).digest("hex");
  assert.equal(hash, readFileSync("scripts/q13/invalid/criteria.sha256", "utf8").trim());
});

test("T-50: a false INVALID proposal keeps its bond unchallenged and loses it when challenged", () => {
  const run = falseInvalid();
  assert.equal(run.bond, toUnits("50"));
  assert.deepEqual(run.unchallenged, { outcome: "INVALID", proposerNet: 0n });
  assert.deepEqual(run.challenged, { outcome: "YES", proposerNet: -toUnits("50") });
  const sponsor = t50()[0]!;
  assert.equal(sponsor.value, toUnits("275.475"), "the saving stays; the trade gain is gone");
  assert.equal(sponsor.breakEven, "0.8463");
});

test("T-51: the smallest stalling cartel is (2a - 1) x 100 jurors, and the stall costs it nothing", () => {
  for (const [truth, jurors] of [[100, 100], [60, 20]] as const) {
    const { stall, below } = smallestStall(truth);
    assert.equal(stall.cartelJurors, jurors);
    assert.equal(below.outcome, "YES", "one juror fewer and the true answer is decided");
    assert.deepEqual([stall.slashed, stall.forfeited], [0n, 0n]);
  }
});

test("T-13b under the rules with INVALID: no trade gain, so every cell is at most the disclosed saving", () => {
  for (const run of rerunT13b()) assert.equal(run.figures.tradeGain, "0", run.cellId);
  const before = t13b.run(t13b.rainCell({ trade: { afterWindow: 1, shares: "1000" } }));
  assert.equal(before.figures.tradeGain, "90.95", "the registered cells still measure p2-alpha-1's half unit");
});
