import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ExactAlgebra, Formulas, IntegerAlgebra, Rational, WAD, type Algebra, type Outcome } from "../packages/mechanism-model/src/index.ts";
import {
  A,
  B,
  BURN,
  C,
  D,
  DAY,
  MARKET,
  O,
  PARAMS,
  RAIN_X_MIN,
  S,
  S2,
  START,
  T0,
  TREASURY,
  cents,
  coalitionScenario,
  commitTime,
  exactWorld,
  fixed,
  integerWorld,
  netOf,
  only,
  plain,
  rainParticipants,
  rainScenario,
  rational,
  runScenario,
  saltOf,
  truncated,
  units,
  xMin,
  SP,
  type LogEntry,
  type World,
} from "./mechanism-model-fixtures.ts";

// Q13 plan, section 2.5 and section 11 (ruling 5): the review scripts' printed numbers, and the spec's worked numbers,
// reproduced by both engines. The vector files are produced once from the scripts with `python3 -I`; each records the
// script's name, its git blob hash and the printed output, and CI runs no Python.

const SCRIPTS = "../docs/superpowers/specs/2026-11-17-long-horizon-review/scripts/";
const WORKED = JSON.parse(readFileSync(new URL("../packages/mechanism-model/vectors/worked-example.json", import.meta.url), "utf8"));
const RECONFIRMED = JSON.parse(readFileSync(new URL("../packages/mechanism-model/vectors/reconfirmed-examples.json", import.meta.url), "utf8"));
const CASHFLOW = JSON.parse(readFileSync(new URL("../packages/mechanism-model/vectors/reopen-cashflow.json", import.meta.url), "utf8"));
const SCRIPT_URLS: Record<string, URL> = {
  "worked_example.py": new URL(`${SCRIPTS}worked_example.py`, import.meta.url),
  "reconfirmed_examples.py": new URL(`${SCRIPTS}reconfirmed_examples.py`, import.meta.url),
  "reopen_cashflow.py": new URL(`${SCRIPTS}reopen_cashflow.py`, import.meta.url),
};

const gitBlobSha = (bytes: Buffer): string => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
const withCommas = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const unsigned = (printed: string): string => printed.replace(/^\+/, "");
const percent = (wad: Rational): string => fixed(wad.mul(Rational.of(100n)), 1);

/** Registers the test once for the integer engine and once for the exact engine. */
type Body = <N>(make: () => World<N>) => void;
function bothEngines(name: string, body: Body): void {
  test(`${name} (integer engine)`, () => body(() => integerWorld()));
  test(`${name} (exact engine)`, () => body(() => exactWorld()));
}

function rainRun<N>(world: World<N>, outcome: Outcome | undefined): LogEntry<N>[] {
  return runScenario(world, rainScenario(outcome));
}

// ------------------------------------------------------------------------------------------------ the vector files

test("each vector file names its script, and the script in the repository still has the recorded blob hash", () => {
  for (const vector of [WORKED, RECONFIRMED, CASHFLOW]) {
    const url = SCRIPT_URLS[vector.script];
    assert.ok(url, `unknown script ${vector.script}`);
    assert.equal(vector.scriptPath, `docs/superpowers/specs/2026-11-17-long-horizon-review/scripts/${vector.script}`);
    assert.equal(vector.command, `python3 -I ${vector.script}`);
    assert.equal(gitBlobSha(readFileSync(url)), vector.scriptGitBlobSha, `${vector.script} changed: regenerate its vector file`);
    assert.ok(Array.isArray(vector.printed) && vector.printed.length > 10);
  }
});

test("every number recorded in a vector file is in the script's printed output", () => {
  const appears = (vector: { printed: string[] }, value: string) => {
    const text = vector.printed.join("\n");
    const bare = value.replace(/^[+-]/, "");
    return text.includes(bare) || text.includes(withCommas(bare));
  };
  const rain = WORKED.rainExample;
  for (const row of Object.values(rain.forecasters) as Record<string, string>[]) for (const [key, value] of Object.entries(row)) if (key !== "side") assert.ok(appears(WORKED, value), `${key} ${value}`);
  for (const w of rain.windows as Record<string, string>[]) for (const value of [w.allowance!, w.requested!, w.meanReportPercent!, w.baselineToPercent!]) assert.ok(appears(WORKED, value), value);
  const rest: string[] = [rain.escrow, rain.fees, rain.poolBeforeSettlement, rain.securityBoundShares, rain.missedRevealForfeitC, rain.settlement.YES.sponsorGetsBack, rain.settlement.NO.burned, ...(Object.values(rain.expectationAt85Percent) as string[])];
  for (const value of rest) assert.ok(appears(WORKED, value), value);
  const r3 = RECONFIRMED.round3;
  for (const value of [r3.certainCost, r3.contestedCost, r3.expectedGainPerShare, r3.safeDepth.shares, r3.bestDrag.safeDepth, r3.bestDrag.atPoints, r3.firstAllowance40000.certainCost, r3.firstAllowance40000.safeDepth, RECONFIRMED.round5.sharePriceAfterTwoYears])
    assert.ok(appears(RECONFIRMED, value), value);
  for (const s of Object.values(CASHFLOW.scenarios) as { sponsorUnderTheProposal: { expectedCost: string }; proposalFee0_02: { window1Liquidity: string } }[]) {
    assert.ok(appears(CASHFLOW, s.sponsorUnderTheProposal.expectedCost));
    assert.ok(appears(CASHFLOW, s.proposalFee0_02.window1Liquidity));
  }
});

// ------------------------------------------------------------------------------------------------ rain example, main case

bothEngines("rain example, main case: the escrow, the windows and the baselines 30% -> 37.5% -> 60% -> 85%", (make) => {
  const world = make();
  const log = rainRun(world, "YES");
  const rain = WORKED.rainExample;
  const opened = only(log, "open", "BountyOpened");
  assert.equal(rational(world, opened.escrow).toString(), RAIN_X_MIN.toString());
  assert.equal(cents(rational(world, opened.escrow)), rain.escrow, "X_min = 490.00 shares plus 6,000 base units, which shows as 490.00");
  assert.equal(rational(world, opened.escrow).sub(Rational.of(units("490"))).toString(), "6000", "the rounding reserve is exactly 6,000 base units");
  const closed = [1, 2, 3].map((t) => only(log, `close:${t}`, "WindowClosed"));
  for (const [i, w] of (rain.windows as Record<string, string>[]).entries()) {
    const ev = closed[i]!;
    assert.equal(fixed(rational(world, ev.requested), 0), w.requested);
    assert.equal(String((100n * rational(world, ev.filled).floor()) / rational(world, ev.revealed).floor()), w.filledPercent, "each filled at");
    assert.equal(percent(rational(world, ev.meanWad)), w.meanReportPercent);
    assert.equal(percent(rational(world, ev.baselineBeforeWad)), w.baselineFromPercent);
    assert.equal(percent(rational(world, ev.baselineAfterWad)), w.baselineToPercent);
    assert.equal(ev.missed, 0n);
  }
  assert.deepEqual(
    closed.map((ev) => rational(world, ev.baselineAfterWad).toString()),
    [units("0.375"), units("0.60"), units("0.85")].map(String),
  );
  assert.equal(rational(world, world.engine.baseline(MARKET, T0 + 100n * DAY).baselineWad).toString(), String(units("0.85")));
});

bothEngines("rain example, main case: every forecaster's deposit, fee, lock, refunds and payouts, to the cent", (make) => {
  const world = make();
  const log = rainRun(world, "YES");
  const rain = WORKED.rainExample;
  const names = new Map([[A, "A"], [B, "B"], [C, "C"], [D, "D"]]);
  for (const p of rainParticipants()) {
    const row = rain.forecasters[names.get(p.who)!] as Record<string, string>;
    const committed = only(log, `commit:${p.who}`, "ForecastCommitted");
    const revealed = only(log, `reveal:${p.who}`, "ForecastRevealed");
    const released = only(log, `release:${p.who}`, "UnfilledReleased");
    const claimed = only(log, `claim:${p.who}`, "ForecastClaimed");
    const w = only(log, `close:${p.window}`, "WindowClosed");
    assert.equal(cents(rational(world, committed.deposit)), row.deposit, `${p.who} deposit`);
    assert.equal(cents(rational(world, committed.fee)), row.fee, `${p.who} fee`);
    const lock = rational(world, released.kept);
    assert.equal(cents(lock), row.lock, `${p.who} lock`);
    assert.equal(cents(rational(world, revealed.refund).add(rational(world, released.refund))), row.returned, `${p.who} returned`);
    assert.equal(cents(rational(world, claimed.amount).sub(lock)), unsigned(row.rain!), `${p.who} if rain`);
    assert.equal(cents(lock.neg()), row.noRain, `${p.who} if no rain`);
    // The filled exposure e = x E / R, the equivalent outcome shares 2 e |p - b|, and the price (b + p) / 2.
    const e = rational(world, committed.request).mul(rational(world, w.filled)).div(rational(world, w.revealed));
    assert.equal(fixed(e, 0), row.filled);
    const b = rational(world, w.baselineBeforeWad);
    const report = rational(world, revealed.effectiveReportWad);
    const distance = report.sub(b).div(Rational.of(WAD));
    assert.equal(fixed(e.mul(Rational.of(2n)).mul(distance), 0), row.outcomeShares);
    assert.equal(plain(b.add(report).div(Rational.of(2n * WAD)), 4), row.price);
    assert.equal(row.side, "YES");
    assert.equal(cents(e.mul(distance).mul(distance)), row.ownView, `${p.who} own view`);
  }
});

bothEngines("rain example, main case: the fees, the settlement at YES and NO, the burn, the bound and the sweep", (make) => {
  const rain = WORKED.rainExample;
  const bySide: Record<string, { forecastersNet: string; sponsorGetsBack: string; burned: string }> = rain.settlement;
  for (const outcome of ["YES", "NO"] as const) {
    const world = make();
    const log = rainRun(world, outcome);
    const settled = only(log, "settle", "BountySettled");
    const gains = rational(world, settled.gains);
    const losses = rational(world, settled.losses);
    assert.equal(cents(rational(world, settled.fees)), rain.fees);
    assert.equal(cents(rational(world, settled.fees).add(rational(world, only(log, "open", "BountyOpened").escrow))), rain.poolBeforeSettlement);
    const want = bySide[outcome]!;
    assert.equal(cents(gains.sub(losses)), unsigned(want.forecastersNet));
    assert.equal(cents(rational(world, settled.sponsorRefund)), want.sponsorGetsBack);
    assert.equal(cents(rational(world, settled.burned)), want.burned);
    assert.equal(rational(world, settled.forfeits).toString(), "0");
    if (outcome === "YES") {
      // 214.525 + 6,000 base units back, nothing burned; G = 278.375, L = 0.
      assert.equal(rational(world, settled.sponsorRefund).toString(), String(units("214.525") + 6000n));
      assert.equal(gains.toString(), String(units("278.375")));
      assert.equal(losses.toString(), "0");
    } else {
      // X back (490.00 + 6,000 base units) and 294.525 burned; L = 291.625.
      assert.equal(rational(world, settled.sponsorRefund).toString(), String(RAIN_X_MIN));
      assert.equal(rational(world, settled.burned).toString(), String(units("294.525")));
      assert.equal(losses.toString(), String(units("291.625")));
      assert.equal(gains.toString(), "0");
    }
    const bound = rational(world, world.engine.boundContribution(MARKET));
    assert.equal(bound.toString(), String(units("570")), "150 + 270 + 150");
    assert.equal(fixed(bound, 0), rain.securityBoundShares);
    assert.equal(rational(world, world.engine.heldShares(MARKET)).toString(), "0", "swept: nothing is held");
  }
});

bothEngines("rain example, INVALID: X back to the sponsor, the 2.90 of fees to the treasury, nothing burned, every deposit back", (make) => {
  const world = make();
  const log = rainRun(world, "INVALID");
  const settled = only(log, "settle", "BountySettled");
  assert.equal(rational(world, settled.sponsorRefund).toString(), String(RAIN_X_MIN));
  assert.equal(rational(world, settled.burned).toString(), "0");
  assert.equal(cents(rational(world, world.ledger.balanceOf(TREASURY))), WORKED.rainExample.fees, "the fees go to the treasury");
  assert.equal(rational(world, world.ledger.balanceOf(BURN)).toString(), "0");
  assert.equal(rational(world, only(log, `claimEscrow:${S}`, "SponsorClaimed").amount).toString(), String(RAIN_X_MIN));
  // Every forecaster gets its whole deposit back and has paid only its fee (I-15).
  for (const p of rainParticipants()) assert.equal(netOf(world, p.who).toString(), rational(world, only(log, `commit:${p.who}`, "ForecastCommitted").fee).neg().toString(), p.who);
});

bothEngines("rain example: what the forecasters and the sponsor expect if 85% is right (189.98, 234.15, 44.18, 81%)", (make) => {
  const yesWorld = make();
  const yes = only(rainRun(yesWorld, "YES"), "settle", "BountySettled");
  const noWorld = make();
  const no = only(rainRun(noWorld, "NO"), "settle", "BountySettled");
  const q = Rational.of(85n, 100n);
  const notQ = Rational.ONE.sub(q);
  const X = Rational.of(RAIN_X_MIN);
  const netYes = rational(yesWorld, yes.gains).sub(rational(yesWorld, yes.losses));
  const netNo = rational(noWorld, no.gains).sub(rational(noWorld, no.losses));
  const forecasters = q.mul(netYes).add(notQ.mul(netNo)).sub(rational(yesWorld, yes.fees));
  const sponsor = q.mul(X.sub(rational(yesWorld, yes.sponsorRefund))).add(notQ.mul(X.sub(rational(noWorld, no.sponsorRefund))));
  const burned = q.mul(rational(yesWorld, yes.burned)).add(notQ.mul(rational(noWorld, no.burned)));
  const want = WORKED.rainExample.expectationAt85Percent;
  assert.equal(cents(forecasters), unsigned(want.forecastersNet));
  assert.equal(cents(sponsor), want.sponsorPays);
  assert.equal(sponsor.toString(), String(units("234.15375")));
  assert.equal(cents(burned), want.burned);
  assert.equal(fixed(forecasters.div(sponsor).mul(Rational.of(100n * WAD)), 0), want.sharePercent);
});

test("rain example: the integer and the exact engine produce identical events and balances (nothing in it rounds)", () => {
  const canon = (log: LogEntry<unknown>[]) => JSON.stringify(log, (_key, value) => (typeof value === "bigint" || value instanceof Rational ? value.toString() : value));
  for (const outcome of ["YES", "NO", "INVALID"] as const) {
    const integer = integerWorld();
    const exact = exactWorld();
    assert.equal(canon(rainRun(integer, outcome)), canon(rainRun(exact, outcome)), outcome);
    for (const account of [S, A, B, C, D, TREASURY, BURN]) assert.equal(integer.ledger.balanceOf(account).toString(), exact.ledger.balanceOf(account).toString(), account);
  }
});

// ------------------------------------------------------------------------------------------------ rain example, "Other rules" variant

bothEngines("rain example, C misses its reveal: C forfeits 225.00, gets nothing back, and the baseline stays at 37.5%", (make) => {
  const world = make();
  const log = runScenario(world, {
    ...rainScenario(undefined),
    participants: rainParticipants({ cMisses: true }).filter((p) => p.who !== D),
    allowances: [units("1000"), units("600")],
    escrow: xMin(units("0.30"), units("1000"), 2n),
  });
  const released = only(log, `release:${C}`, "UnfilledReleased");
  assert.equal(released.revealed, false);
  assert.equal(cents(rational(world, released.kept)), WORKED.rainExample.missedRevealForfeitC);
  assert.equal(rational(world, released.kept).toString(), String(units("225")), "alone, x = 600 = B: the whole deposit");
  assert.equal(rational(world, released.refund).toString(), "0", "and nothing comes back");
  const closed = only(log, "close:2", "WindowClosed");
  assert.equal(rational(world, closed.revealed).toString(), "0", "R = 0");
  assert.equal(rational(world, closed.baselineAfterWad).toString(), String(units("0.375")), "rule 5: the baseline stays at 37.5%");
  assert.equal(closed.missed, 1n);
  assert.equal(rational(world, world.engine.bountyOf(MARKET).forfeits).toString(), String(units("225")));
});

// ------------------------------------------------------------------------------------------------ T-13a

bothEngines("T-13a: a sponsor with its own forecasting identity nets +53.25 at NO and -150.225 at YES; an outsider +59.775; the sponsor role adds -6.525", (make) => {
  const no = make();
  const noLog = runScenario(no, coalitionScenario(SP, "NO"));
  const coalitionNo = netOf(no, S, SP);
  const outsiderNo = netOf(no, SP);
  assert.equal(coalitionNo.toString(), String(units("53.25")));
  assert.equal(outsiderNo.toString(), String(units("59.775")));
  assert.equal(coalitionNo.sub(outsiderNo).toString(), String(units("-6.525")), "the sponsor role adds -6.525");
  // The pieces of ruling 5: refund 483.475, own payout 60.375, own fee 0.60, A's and B's losses 51.25, fees 2.60.
  const settled = only(noLog, "settle", "BountySettled");
  const xMinT2 = xMin(units("0.30"), units("1000"), 2n);
  assert.equal(rational(no, only(noLog, `claimEscrow:${S}`, "SponsorClaimed").amount).toString(), String(units("483.475") + 4000n), "refund 483.475 (plus the 4,000-unit reserve of T = 2)");
  assert.equal(rational(no, settled.gains).toString(), String(units("60.375")), "the identity's payout is all of G at NO");
  assert.equal(rational(no, settled.losses).toString(), String(units("51.25")));
  assert.equal(rational(no, settled.fees).toString(), String(units("2.60")));
  assert.equal(rational(no, only(noLog, `commit:${SP}`, "ForecastCommitted").fee).toString(), String(units("0.60")));
  assert.equal(rational(no, settled.sponsorRefund).sub(Rational.of(xMinT2)).toString(), String(units("-6.525")), "6.525 of the sponsor's own escrow pays the identity");
  // The general rule: the coalition's net is min(G_own, F + M + L) - own fee; an outsider's is G_own - own fee.
  const gOwn = rational(no, settled.gains);
  const pool = rational(no, settled.fees).add(rational(no, settled.forfeits)).add(rational(no, settled.losses));
  assert.equal(coalitionNo.toString(), (gOwn.lte(pool) ? gOwn : pool).sub(Rational.of(units("0.60"))).toString());

  const yes = make();
  runScenario(yes, coalitionScenario(SP, "YES"));
  assert.equal(netOf(yes, S, SP).toString(), String(units("-150.225")));
  assert.equal(netOf(yes, SP).toString(), String(units("-150.225")), "the same loss for an outsider with the same report");
  assert.equal(netOf(yes, S).toString(), "0", "the sponsor gets all of X back at YES (I-1)");
});

bothEngines("T-13a: an outsider that holds the same identity, with another account as sponsor, gets +59.775 and the sponsor -6.525", (make) => {
  const world = make();
  runScenario(world, { ...coalitionScenario(O, "NO"), sponsor: S2 });
  assert.equal(netOf(world, O).toString(), String(units("59.775")));
  assert.equal(netOf(world, S2).toString(), String(units("-6.525")));
});

// ------------------------------------------------------------------------------------------------ round 3 (Q19)

const HALF = Rational.of(units("0.50"));
function round3(exactF: Formulas<Rational>, firstAllowance: bigint) {
  const bt = Rational.of(firstAllowance);
  const bn = bt.mul(Rational.of(17n, 18n)); // 18 equal steps: the second window gets 17/18 of the first
  const phi = Rational.of(units("0.0002"));
  const certain = (d: Rational) => exactF.certainCost(bt, bn, d, phi);
  const contested = (d: Rational) => exactF.contestedCost(bt, d, phi);
  // Maker K quotes YES at 0.50 - d + 0.03 and M pays a 1% trading fee on the price; the true chance is 0.50 (script, round 3).
  const gainPerShare = (d: Rational) => {
    const price = HALF.sub(d).add(Rational.of(units("0.03")));
    return HALF.sub(price).sub(price.mul(Rational.of(1n, 100n))).div(Rational.of(WAD));
  };
  return { bt, bn, certain, contested, gainPerShare };
}

test("round 3: certain cost 0.94, contested cost 10.20, safe depth, the gains at 136 and 500 shares, the best drag, and 575 at 40,000", () => {
  const r3 = RECONFIRMED.round3;
  const exactF = new Formulas(new ExactAlgebra());
  const intF = new Formulas(new IntegerAlgebra());
  const { bt, bn, certain, contested, gainPerShare } = round3(exactF, units("1000"));
  const d = Rational.of(units("0.10"));
  const certainCost = certain(d);
  const contestedCost = contested(d);
  assert.equal(fixed(certainCost, 4), r3.certainCost, "0.9444 as the script prints it");
  assert.equal(fixed(certainCost, 2), "0.94", "spec 4.10: 0.94");
  assert.equal(fixed(contestedCost, 4), r3.contestedCost);
  assert.equal(fixed(contestedCost, 2), "10.20", "spec 4.10: 10.20");
  // The integer costs round both terms down (A-10): never above the exact cost, and less than two base units below it.
  const intCertain = intF.certainCost(bt.floor(), bn.floor(), units("0.10"), units("0.0002"));
  assert.ok(Rational.of(intCertain).lte(certainCost) && certainCost.sub(Rational.of(intCertain)).lt(Rational.of(2n)));
  assert.equal(intF.contestedCost(units("1000"), units("0.10"), units("0.0002")), contestedCost.floor());
  // The window-t and window-t+1 lines of the script: a drag of 10 points costs 10.000 in window t and returns 9.444 in t+1.
  assert.equal(fixed(bt.mul(d).mul(d).div(Rational.of(WAD * WAD)), 3), r3.windowT.expectedLoss);
  assert.equal(fixed(bn.mul(d).mul(d).div(Rational.of(WAD * WAD)), 3), r3.windowT1.expectedGain);
  assert.equal(fixed(bt.mul(Rational.of(units("0.0002"))).div(Rational.of(WAD)), 3), r3.windowT.entryFee);
  assert.equal(fixed(bn.mul(Rational.of(units("0.0002"))).div(Rational.of(WAD)), 3), r3.windowT1.entryFee);
  assert.equal(fixed(bn, 1), r3.secondAllowance);

  const gain = gainPerShare(d);
  assert.equal(plain(gain, 4), r3.expectedGainPerShare);
  // The safe depth: certain cost over the gain per share. The script prints 14.4 (rounded half up). Only the plan had
  // 14.3, the same number cut at one decimal; the spec says "about 14". The model's value is 14.3746..., which is both.
  const depth = certainCost.div(Rational.of(WAD)).div(gain);
  assert.equal(plain(depth, 1), r3.safeDepth.shares);
  assert.equal(truncated(depth.mul(Rational.of(WAD)), 1), "14.3");
  assert.ok(depth.gt(Rational.of(143n, 10n)) && depth.lt(Rational.of(144n, 10n)));
  // The gain at 14, 136 and 500 shares, after the certain cost: -0.02, +7.99 (+8.0) and +31.91 (+31.9).
  for (const [shares, key, oneDecimal] of [[14n, "14", undefined], [136n, "136", "8.0"], [500n, "500", "31.9"]] as const) {
    const grossGain = Rational.of(shares).mul(gain);
    const net = grossGain.sub(certainCost.div(Rational.of(WAD)));
    assert.equal(plain(grossGain, 2), r3.depth[key].gain);
    assert.equal(plain(net, 2), unsigned(r3.depth[key].afterCertainCost));
    if (oneDecimal !== undefined) assert.equal(plain(net, 1), oneDecimal);
  }
  // The drag that minimises the safe depth over 4 to 40 points: 12.6 points and 13.8 shares.
  let best: { points: bigint; depth: Rational } | undefined;
  for (let points = 40n; points <= 400n; points++) {
    const drag = Rational.of(points * 10n ** 15n);
    const candidate = certain(drag).div(Rational.of(WAD)).div(gainPerShare(drag));
    if (!best || candidate.lt(best.depth)) best = { points, depth: candidate };
  }
  assert.equal(plain(Rational.of(best!.points, 10n), 1), r3.bestDrag.atPoints);
  assert.equal(plain(best!.depth, 1), r3.bestDrag.safeDepth);
  // A first-window allowance of 40,000: certain cost 37.78 and a safe depth of 575 shares.
  const big = round3(exactF, units("40000"));
  assert.equal(fixed(big.certain(d), 2), r3.firstAllowance40000.certainCost);
  assert.equal(plain(big.certain(d).div(Rational.of(WAD)).div(gain), 0), r3.firstAllowance40000.safeDepth);
});

// ------------------------------------------------------------------------------------------------ round 5 (Q7, spec 4.3)

function round5<N>(algebra: Algebra<N>, num: (value: bigint) => N): void {
  const f = new Formulas(algebra);
  const value = algebra.rational(f.boundValue(num(units("570")), num(0n), num(units("1.0816")), num(WAD)));
  assert.equal(cents(value), "616.51", "570 shares at 1.0816 are worth 616.51 (spec 4.3)");
  // A two-year market with 1,000 bound shares at rho = 4% reserves 80 shares at creation, 40 after one year, none at its deadline.
  const YEAR = 365n * DAY;
  const s1 = units("1000");
  const s2 = s1 * 2n * YEAR; // share-seconds: every bound share runs to the hard deadline, two years out
  const reserveAt = (now: bigint) => algebra.rational(f.boundReserve(num(units("0.04")), num(s1), num(s2), num(now), num(YEAR))).toString();
  assert.equal(reserveAt(0n), String(units("80")));
  assert.equal(reserveAt(YEAR), String(units("40")));
  assert.equal(reserveAt(2n * YEAR), "0");
  assert.equal(reserveAt(3n * YEAR), "0", "past the deadline there is no reserve, and no underflow");
}

test("round 5: price 1.0816 after two years at 4%, 570 bound shares worth 616.51, and the reserve 80, 40 and 0 shares", () => {
  const price = Rational.of(26n, 25n).mul(Rational.of(26n, 25n)); // (1 + 4%)^2
  assert.equal(plain(price, 4), RECONFIRMED.round5.sharePriceAfterTwoYears);
  round5(new IntegerAlgebra(), (v) => v);
  round5(new ExactAlgebra(), (v) => Rational.of(v));
});

// ------------------------------------------------------------------------------------------------ cash flows (the earlier rule)

test("cash flows: the earlier rule's sponsor cost for scenarios A and D (608 and 3,648) and the allowance each escrow buys", () => {
  const exactF = new Formulas(new ExactAlgebra());
  const intF = new Formulas(new IntegerAlgebra());
  const scenarios: Record<string, { escrow: bigint; edge: string; noise: string }> = {
    A: { escrow: 10_000n, edge: "0.05", noise: "0.03" },
    B: { escrow: 10_000n, edge: "0.05", noise: "0.03" },
    C: { escrow: 10_000n, edge: "0.04", noise: "0.07" },
    D: { escrow: 10_000n, edge: "0.10", noise: "0.02" },
    E: { escrow: 100_000n, edge: "0.10", noise: "0.02" },
  };
  for (const [letter, p] of Object.entries(scenarios)) {
    const scenario = CASHFLOW.scenarios[letter];
    // b0 = 50% buys a first-window allowance of X / 0.25; the model's X_min for it is X plus the 2 T B_1 reserve.
    const b1 = units(String(p.escrow * 4n));
    assert.equal(fixed(b1, 0), scenario.proposalFee0_02.window1Liquidity);
    const requirement = exactF.escrowRequirement(Rational.of(units("0.50")), Rational.of(b1), 18n);
    assert.equal(requirement.sub(Rational.of(units(String(p.escrow)))).toString(), String(2n * 18n * p.escrow * 4n), "the reserve is 2 T B_1 / W base units");
    assert.equal(fixed(requirement, 0), scenario.sponsorUnderTheProposal.escrow);
    // The sponsor's expected cost is the forecasters' expected revenue: the sum over 18 windows of B_t (edge^2 - noise^2),
    // with B_t falling in equal steps from B_1 (script `proposal`).
    let revenue = Rational.ZERO;
    for (let i = 0n; i < 18n; i++) revenue = revenue.add(Rational.of(b1 * (18n - i), 18n));
    const edge2 = Rational.of(units(p.edge)).mul(Rational.of(units(p.edge)));
    const noise2 = Rational.of(units(p.noise)).mul(Rational.of(units(p.noise)));
    const cost = revenue.mul(edge2.sub(noise2)).div(Rational.of(WAD * WAD));
    assert.equal(plain(cost.div(Rational.of(WAD)), 1), scenario.sponsorUnderTheProposal.expectedCost, `scenario ${letter}`);
  }
  assert.equal(CASHFLOW.scenarios.A.sponsorUnderTheProposal.expectedCost, "608.0");
  assert.equal(CASHFLOW.scenarios.D.sponsorUnderTheProposal.expectedCost, "3648.0");
  // The integer engine opens that 18-window bounty at exactly X_min and refuses one base unit less.
  const world = integerWorld({ ...PARAMS, maxWindows: 18n });
  const allowances = Array.from({ length: 18 }, (_, i) => (units("40000") * BigInt(18 - i)) / 18n);
  const x = intF.escrowRequirement(units("0.50"), allowances[0]!, 18n);
  assert.equal(x, units("10000") + 2n * 18n * 40000n);
  const args = { b0Wad: units("0.50"), entryFeeWad: units("0.0002"), commitStarts: Array.from({ length: 18 }, (_, i) => T0 + 2n * DAY + BigInt(i) * 2n * DAY), allowances, escrow: x - 1n, attributionURI: "ipfs://cash-flow" };
  assert.throws(() => world.engine.openBounty({ marketId: MARKET, sender: S, now: T0, args }), { error: "InsufficientEscrow" });
  world.engine.openBounty({ marketId: MARKET, sender: S, now: T0, args: { ...args, escrow: x } });
});

// ------------------------------------------------------------------------------------------------ the spec's other worked numbers

test("spec 4.2.4 and 4.2.5: the commit deposits, fees and bound growth of A and B, the refund at reveal, and the window caps 1,400, 750 and 360", () => {
  const world = integerWorld();
  const log = rainRun(world, undefined);
  const committed = (who: string) => only(log, `commit:${who}`, "ForecastCommitted");
  assert.equal(cents(committed(A).deposit), "232.50");
  assert.equal(cents(committed(B).deposit), "150.00");
  assert.equal(cents(committed(A).fee), "1.00");
  assert.equal(cents(committed(B).fee), "1.00");
  const grows = world.bound.calls.filter((c) => c.kind === "increase").map((c) => c.delta);
  assert.deepEqual(grows.slice(0, 2), [units("300"), units("200")], "A's bound grows by 300, B's by 200");
  const f = world.engine.formulas;
  assert.equal(f.windowCap(units("1000"), units("0.30")), units("1400"));
  assert.equal(f.windowCap(units("600"), units("0.375")), units("750"));
  assert.equal(f.windowCap(units("300"), units("0.60")), units("360"));
  // Reveal: A's refund is 162.50 and its bound contribution goes from 300 to 200, so the sink hears a fall of 100.
  assert.equal(only(log, `reveal:${A}`, "ForecastRevealed").refund, units("162.50"));
  assert.equal(only(log, `reveal:${B}`, "ForecastRevealed").refund, units("117.50"));
  assert.ok(world.bound.calls.some((c) => c.kind === "decrease" && c.delta === units("100")));
  // Release: A keeps 35.00 and gets 35.00 back, B keeps 16.25 and gets 16.25 back.
  assert.equal(only(log, `release:${A}`, "UnfilledReleased").refund, units("35"));
  assert.equal(only(log, `release:${B}`, "UnfilledReleased").kept, units("16.25"));
});

bothEngines("spec 4.2.7: a missed commit of 1,000 against R = 600 and B = 1,000 forfeits 62.5% of its deposit", (make) => {
  const world = make();
  const log = runScenario(world, {
    b0: units("0.50"),
    phi: units("0.001"),
    allowances: [units("1000")],
    escrow: xMin(units("0.50"), units("1000"), 1n),
    sponsor: S,
    participants: [
      { who: A, window: 1n, request: units("600"), band: units("0.10"), report: units("0.55") },
      { who: B, window: 1n, request: units("1000"), band: units("0.10"), report: undefined },
    ],
  });
  const released = only(log, `release:${B}`, "UnfilledReleased");
  const committed = only(log, `commit:${B}`, "ForecastCommitted");
  assert.equal(rational(world, committed.deposit).toString(), String(units("110")));
  // The forfeit is ceil(deposit * B / (R + x)) = 110 * 1000 / 1600 = 68.75, which is 62.5% of the deposit.
  assert.equal(rational(world, released.kept).toString(), String(units("68.75")));
  assert.equal(rational(world, released.kept).div(rational(world, committed.deposit)).toString(), "5/8");
});

test("spec OQ-16: with B_t = 40,000 and b = 50% a window counts at most cap_t = 40,000, while one identity alone would add 80,000", () => {
  const world = integerWorld();
  world.engine.openBounty({
    marketId: MARKET,
    sender: S,
    now: T0,
    args: { b0Wad: units("0.50"), entryFeeWad: units("0.0002"), commitStarts: START.slice(0, 2), allowances: [units("40000"), units("30000")], escrow: xMin(units("0.50"), units("40000"), 2n), attributionURI: "ipfs://squat" },
  });
  const f = world.engine.formulas;
  assert.equal(f.commitBound(units("40000"), units("1.0")), units("80000"), "rule 11 as written: 2 x delta");
  assert.equal(f.windowCap(units("40000"), units("0.50")), units("40000"));
  for (const who of [A, B, C]) {
    const events = world.engine.commit({ marketId: MARKET, sender: who, now: commitTime(START[0]!), window: 1n, request: units("40000"), bandWad: units("1.0"), commitment: world.engine.commitmentOf(MARKET, 1n, who, units("0.5"), saltOf(who, 1n)) });
    const committed = events.find((ev) => ev.name === "ForecastCommitted");
    assert.ok(committed && committed.name === "ForecastCommitted");
    assert.equal(committed.deposit, units("30000"), "a deposit of 30,000");
    assert.equal(committed.fee, units("8"), "a fee of 8");
  }
  assert.deepEqual(
    world.bound.calls.filter((c) => c.kind === "increase").map((c) => c.delta),
    [units("40000"), 0n, 0n],
    "the rise is 40,000, then 0 and 0, and a zero call is still made",
  );
  assert.equal(world.bound.total, units("40000"));
  assert.equal(world.engine.boundContribution(MARKET), units("40000"));
});

bothEngines("spec 4.2.3: a second sponsor adding X / 2 scales the allowances to 1,500, 900 and 450; adding a round 245.00 leaves them 6,123, 3,674 and 1,837 base units short and still passes", (make) => {
  for (const [amount, shortfall] of [
    [units("245") + 3000n, [0n, 0n, 0n]],
    [units("245"), [6123n, 3674n, 1837n]],
  ] as const) {
    const world = make();
    world.engine.openBounty({ marketId: MARKET, sender: S, now: T0, args: { b0Wad: units("0.30"), entryFeeWad: units("0.001"), commitStarts: START, allowances: rainScenario(undefined).allowances, escrow: RAIN_X_MIN, attributionURI: "ipfs://rain" } });
    const events = world.engine.addEscrow({ marketId: MARKET, sender: S2, now: T0 + DAY, amount });
    const added = events[0]!;
    assert.equal(added.name, "EscrowAdded");
    if (added.name !== "EscrowAdded") return;
    const got = added.allowances.map((a) => rational(world, a));
    const base = [units("1000"), units("600"), units("300")];
    if (world.algebra.kind === "exact") {
      // Exactly B_t (X + a) / X, with no flooring.
      const ratio = Rational.of(RAIN_X_MIN + amount, RAIN_X_MIN);
      assert.deepEqual(got.map(String), base.map((b) => Rational.of(b).mul(ratio).toString()));
    } else {
      assert.deepEqual(got.map(String), [units("1500"), units("900"), units("450")].map((w, i) => String(w - shortfall[i]!)));
    }
    assert.equal(rational(world, added.escrow).toString(), String(RAIN_X_MIN + amount));
    // The scaled schedule still meets the escrow requirement: exactly, when the amount is exactly X / 2.
    const requirement = rational(world, world.engine.formulas.escrowRequirement(world.num(units("0.30")), added.allowances[0]!, 3n));
    assert.ok(requirement.lte(rational(world, added.escrow)));
    if (amount === units("245") + 3000n && world.algebra.kind === "integer") {
      assert.equal(rational(world, added.escrow).toString(), String(units("735") + 9000n), "X becomes 735 x 10^18 + 9,000");
      assert.equal(requirement.toString(), String(units("735") + 9000n), "and the requirement is met exactly");
    }
  }
});

test("spec 4.2.9: sponsors holding 490.00 + 6,000 and 245.00 + 3,000 base units split a refund of 100.00 + 1 base unit as 66,666,666,666,666,666,667 and 33,333,333,333,333,333,333", () => {
  const algebra = new IntegerAlgebra();
  const refund = units("100") + 1n;
  const x = RAIN_X_MIN + units("245") + 3000n;
  const first = algebra.mulDiv(refund, RAIN_X_MIN, x, "Floor", "sponsorShare");
  const second = algebra.mulDiv(refund, units("245") + 3000n, x, "Floor", "sponsorShare");
  assert.equal(first, 66_666_666_666_666_666_667n);
  assert.equal(second, 33_333_333_333_333_333_333n);
  assert.equal(refund - first - second, 1n, "1 base unit is left for the sweep");
  // And in a run: two sponsors share the refund pro rata, and the sweep burns what rounding leaves (I-24).
  const world = integerWorld();
  const log = runScenario(world, { ...rainScenario("YES"), coSponsors: [{ who: S2, amount: units("245") + 3000n }] });
  const refunds = [S, S2].map((sponsor) => only(log, `claimEscrow:${sponsor}`, "SponsorClaimed").amount);
  const settled = only(log, "settle", "BountySettled");
  assert.ok(refunds[0]! + refunds[1]! <= settled.sponsorRefund);
  assert.ok(settled.sponsorRefund - refunds[0]! - refunds[1]! < 2n, "fewer base units than sponsors are left over");
  assert.equal(world.engine.heldShares(MARKET), 0n);
});

bothEngines("spec 4.2.8: INVALID is worth 275.475 to sponsor S at a true YES and 291.625 to the forecasters at a true NO", (make) => {
  const yes = make();
  const yesSettled = only(rainRun(yes, "YES"), "settle", "BountySettled");
  assert.equal(Rational.of(RAIN_X_MIN).sub(rational(yes, yesSettled.sponsorRefund)).toString(), String(units("275.475")));
  const no = make();
  const noSettled = only(rainRun(no, "NO"), "settle", "BountySettled");
  assert.equal(rational(no, noSettled.losses).toString(), String(units("291.625")));
  assert.equal(rational(no, noSettled.sponsorRefund).toString(), String(RAIN_X_MIN), "and nothing to the sponsor");
});

test("spec 4.2.9: forecaster A is paid 100.00 if it rains and has nothing to claim if it does not", () => {
  const yes = integerWorld();
  assert.equal(only(rainRun(yes, "YES"), `claim:${A}`, "ForecastClaimed").amount, units("100"));
  const no = integerWorld();
  const entry = rainRun(no, "NO").find((l) => l.label === `claim:${A}`);
  assert.equal(entry?.reverted, "NothingToClaim");
});
