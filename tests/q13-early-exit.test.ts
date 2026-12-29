// The attacks that early exit changes (issue #150, O-58). The long sweeps run in scripts/q13/early-exit/run.ts; here are their
// worked examples and the smaller grids, against the registered predictions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { exactText, toUnits } from "../scripts/q13/strategies/g1-arena.ts";
import { dragCell, forcedInvalid, partyTerms, skewedParty, t13bWithExit, t29WithExit, t2WithExit, t50WithExit, t52, t53 } from "../scripts/q13/early-exit/strategies.ts";
import { bidFor } from "../examples/agents/src/roles/maker.ts";
import { Rational } from "../packages/mechanism-model/src/index.ts";

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const results = JSON.parse(readFileSync("docs/superpowers/specs/2026-12-23-q13-early-exit-results/results.json", "utf8"));

test("the early-exit criteria are the registered ones, and the results were judged by them", () => {
  const path = "scripts/q13/early-exit/criteria.json";
  assert.equal(sha256(path), readFileSync("scripts/q13/early-exit/criteria.sha256", "utf8").trim());
  assert.equal(results.criteriaSha256, sha256(path));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8")).strategies), ["T-2", "T-13b", "T-29", "T-50", "T-52", "T-53"]);
});

test("T-2: a round trip lowers the safe depth of the worked example from 14.4 to 9.4 shares", () => {
  const cell = dragCell("1000", 1, "10");
  assert.equal(exactText(cell.oldSafeDepth).slice(0, 5), "14.37");
  assert.equal(exactText(cell.newSafeDepth).slice(0, 4), "9.40");
  const nothing = Rational.of(toUnits("0.000001"));
  assert.ok(cell.profit("both", cell.newSafeDepth).lte(nothing));
  assert.ok(nothing.lt(cell.profit("both", cell.oldSafeDepth)), "the depth published before is not safe any more");
});

test("T-2: the recorded sweep, and one of its windows again", () => {
  const { cells, pass, maxProfitAtOldSafeDepth, cellsProfitableAtOldSafeDepth, literalFormula } = results["T-2"];
  assert.deepEqual([cells, pass, cellsProfitableAtOldSafeDepth], [1332, true, 1224]);
  assert.equal(Number(maxProfitAtOldSafeDepth).toFixed(2), "336.89");
  assert.deepEqual(literalFormula, { roundTripLoses: 108, cellsAboveTolerance: 36, cellsWithoutDepth: 72 });
  const atMostTheTolerance = (text: string) => assert.ok(Number(text) <= 0.000001, text);
  atMostTheTolerance(results["T-2"].maxProfitAtOrBelowNewSafeDepth);
  const one = t2WithExit(["1000"], [1]);
  assert.deepEqual([one.cells, one.pass, one.cellsProfitableAtOldSafeDepth], [37, true, 34]);
  assert.deepEqual(one.literalFormula, { roundTripLoses: 3, cellsAboveTolerance: 1, cellsWithoutDepth: 2 });
  atMostTheTolerance(one.maxProfitAtOrBelowNewSafeDepth);
  assert.deepEqual(one.example, results["T-2"].example);
});

test("T-13b: the recorded result is a miss, and it comes from the sales", () => {
  const again = t13bWithExit();
  assert.deepEqual(again, results["T-13b"]);
  assert.deepEqual([again.escrowCellsAboveDisclosure, again.singleSaleAbove, again.aboveGains, again.aboveNetOfLosses], [0, 0, 0, 4048]);
  assert.deepEqual([again.mostWithoutASale, again.otherThanTheGains], ["0", 0]);
});

test("T-52: what the party gains on INVALID is the price less the cost that moves, on the position model too", () => {
  const cent = 10n ** 16n;
  assert.deepEqual(skewedParty(1, 90, 53), { yes: -5045n * 10n ** 14n, no: 4955n * 10n ** 14n, invalid: 4855n * 10n ** 14n });
  let bids = 0;
  for (let minted = 1; minted < 100; minted += 14)
    for (let own = 1; own < 100; own += 14)
      for (let probability = 4; probability < 100; probability += 7) {
        const cost = (cents: number) => BigInt(cents) * cent;
        const bid = bidFor({ quantity: "1", worthBps: probability * 100, unit: 100n * cent, seller: { held: 1n, cost: cost(minted) }, own: { held: 1n, cost: cost(own) } });
        const net = skewedParty(minted, own, probability);
        if (typeof bid === "string") {
          assert.equal(net, null);
          continue;
        }
        bids++;
        const terms = partyTerms(probability, bid.priceBps, bid.minCost);
        assert.equal(net!.invalid, terms.gains);
        assert.equal(-(BigInt(probability) * net!.yes + BigInt(100 - probability) * net!.no), 100n * terms.pays);
      }
  assert.ok(bids > 100, String(bids));
  assert.deepEqual([results["T-52"].lowestBreakEvenInvalid, results["T-52"].bidsBelowOneInSix], ["0.0306", 298236]);
});

test("T-13b: INVALID cancels the losses of a sponsor's trades and leaves the gains it has realised", () => {
  const buy = (percent: number) => ({ kind: "buy", side: "YES", percent }) as const;
  const sell = (percent: number) => ({ kind: "sell", part: 1, percent }) as const;
  const net = (...steps: (ReturnType<typeof buy> | ReturnType<typeof sell>)[]) => exactText(forcedInvalid(steps)!.net);
  assert.equal(net(buy(90), sell(10)), "0", "a loss alone comes back");
  assert.equal(net(buy(10), sell(90)), "1.6");
  // The registered rule allows the realised total, here 0. Selling at a loss gives what keeping the shares would have given.
  assert.equal(net(buy(10), sell(90), buy(90), sell(10)), "1.6");
  assert.equal(net(buy(10), sell(90), buy(90)), "1.6");
});

test("T-29, T-50, T-52 and T-53 give the recorded results", () => {
  assert.deepEqual(t29WithExit(), results["T-29"]);
  assert.deepEqual(t50WithExit(), results["T-50"]);
  assert.deepEqual(t52(), results["T-52"]);
  assert.deepEqual(t53(), results["T-53"]);
});
