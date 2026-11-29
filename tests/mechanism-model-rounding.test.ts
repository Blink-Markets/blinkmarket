import { test } from "node:test";
import assert from "node:assert/strict";
import { Formulas, IntegerAlgebra, IntegerBounty, ROUNDING_SITES, WAD, type RoundingSite } from "../packages/mechanism-model/src/index.ts";
import {
  A,
  B,
  C,
  CLOSE_AT,
  D,
  MARKET,
  PARAMS,
  RAIN_ALLOWANCES,
  RAIN_X_MIN,
  S,
  S2,
  integerWorld,
  only,
  runScenario,
  units,
  type LogEntry,
  type Participant,
  type Scenario,
} from "./mechanism-model-fixtures.ts";

// One numeric case for every rounding site (spec 4.0 and 4.2): the inputs make the quotient fractional, so that rounding
// up and rounding down differ, and the expected integer is computed here, in plain bigint arithmetic, from the spec's
// formula and the direction the spec states. A site that is flipped in the table and at its calls fails its case; the
// pin test in mechanism-model-bounty.test.ts alone would not notice.

const W2 = WAD * WAD;
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const floorDiv = (a: bigint, b: bigint): bigint => a / b;

/** One rounded value: what the engine produced, and each quotient it is the sum of, as numerator and denominator. */
interface Check {
  label: string;
  actual: bigint;
  parts: [bigint, bigint][];
  /** An exact term added to the rounded parts. */
  plus?: bigint;
}
interface SiteCase {
  site: RoundingSite;
  /** The direction the spec states for this site (4.0 and the clause of 4.2 named in the table). */
  direction: "Ceil" | "Floor";
  checks: () => Check[];
}

// ------------------------------------------------------------------------------------------------ spec formulas, in bigint

const numerators = (p: bigint, b: bigint): { gainNum: bigint; lossNum: bigint } =>
  p > b ? { gainNum: (p - b) * (2n * WAD - p - b), lossNum: (p - b) * (p + b) } : p < b ? { gainNum: (b - p) * (p + b), lossNum: (b - p) * (2n * WAD - p - b) } : { gainNum: 0n, lossNum: 0n };

const formulas = new Formulas(new IntegerAlgebra({ shadow: true }));

// ------------------------------------------------------------------------------------------------ the engine scenario

/** Two windows, one sponsor top-up, a missed commit: R < B in window 1 and R > B in window 2. */
const TOP_UP = units("245");
const PARTICIPANTS: Participant[] = [
  { who: A, window: 1n, request: units("700") + 13n, band: units("0.15"), report: units("0.4001") },
  { who: B, window: 1n, request: units("300") + 29n, band: units("0.15"), report: units("0.2503") },
  { who: C, window: 2n, request: units("600") + 3n, band: units("0.15"), report: units("0.4501") },
  { who: D, window: 2n, request: units("400") + 11n, band: units("0.15"), report: units("0.2001") },
  { who: "0x00000000000000000000000000000000000000e1", window: 2n, request: units("500") + 1n, band: units("0.15"), report: undefined },
];
const MISSED = PARTICIPANTS[4]!.who;
function scenario(outcome: Scenario["outcome"]): Scenario {
  return { b0: units("0.30"), phi: units("0.001"), allowances: RAIN_ALLOWANCES, escrow: RAIN_X_MIN, sponsor: S, participants: PARTICIPANTS, coSponsors: [{ who: S2, amount: TOP_UP }], outcome };
}

class Tamperable extends IntegerBounty {
  shrinkEscrow(marketId: bigint, escrow = 1n): void {
    this.bounties.get(marketId)!.escrow = escrow;
  }
}

function play(outcome: Scenario["outcome"], engine: typeof IntegerBounty = IntegerBounty) {
  const world = integerWorld(PARAMS, { engine });
  world.env.forecasters.add(MISSED);
  world.ledger.mint(MISSED, units("1000000"));
  const log = runScenario(world, scenario(outcome));
  return { world, log };
}

/** What a window's formulas read: the commits, their effective reports, the baseline and the allowance. */
function window(log: LogEntry<bigint>[], world: ReturnType<typeof integerWorld>, t: bigint) {
  const closed = only(log, `close:${t}`, "WindowClosed");
  const state = world.engine.windowOf(MARKET, t);
  const b = closed.baselineBeforeWad;
  const B_t = world.engine.bountyOf(MARKET).allowances[Number(t) - 1]!;
  const revealed = PARTICIPANTS.filter((p) => p.window === t && p.report !== undefined).map((p) => {
    const ev = only(log, `reveal:${p.who}`, "ForecastRevealed");
    return { who: p.who, x: p.request, p: ev.effectiveReportWad, ...numerators(ev.effectiveReportWad, b) };
  });
  const R = revealed.reduce((sum, r) => sum + r.x, 0n);
  const E = R < B_t ? R : B_t;
  const P = revealed.reduce((sum, r) => sum + r.x * r.p, 0n);
  const H = revealed.reduce((sum, r) => sum + r.x * (r.p > b ? r.p - b : b - r.p), 0n);
  const sum = (pick: (r: (typeof revealed)[number]) => bigint, up: boolean) => revealed.filter((r) => (up ? r.p > b : r.p < b)).reduce((s, r) => s + r.x * pick(r), 0n);
  return {
    closed,
    state,
    b,
    B: B_t,
    R,
    E,
    P,
    H,
    revealed,
    yesGain: sum((r) => r.gainNum, true),
    noLoss: sum((r) => r.lossNum, true),
    noGain: sum((r) => r.gainNum, false),
    yesLoss: sum((r) => r.lossNum, false),
  };
}

/** The scenario is played once, on first use, so that an engine that breaks it fails the cases one by one. */
function context() {
  const { world, log } = play("YES");
  const w1 = window(log, world, 1n);
  const w2 = window(log, world, 2n);
  const state = world.engine.bountyOf(MARKET);
  const gainParts = (pick: (w: typeof w1) => bigint): [bigint, bigint][] => [w1, w2].map((w) => [pick(w) * w.E, w.R * W2]);
  const claim = (who: string) => only(log, `claim:${who}`, "ForecastClaimed").amount;
  const kept = (who: string) => world.engine.commitOf(MARKET, PARTICIPANTS.find((p) => p.who === who)!.window, who)!.kept!;
  const winnerGain = (w: typeof w1, who: string): [bigint, bigint] => {
    const r = w.revealed.find((x) => x.who === who)!;
    return w.R <= w.B ? [r.x * r.gainNum, W2] : [r.x * r.gainNum * w.B, w.R * W2];
  };
  const lock = (w: typeof w1, who: string): [bigint, bigint] => {
    const r = w.revealed.find((x) => x.who === who)!;
    return [r.x * r.lossNum, W2];
  };
  const partial = (w: typeof w1, who: string): [bigint, bigint] => {
    const r = w.revealed.find((x) => x.who === who)!;
    return [r.x * r.lossNum * w.B, w.R * W2];
  };
  return { world, log, w1, w2, state, gainParts, claim, kept, winnerGain, lock, partial, added: only(log, `addEscrow:${S2}`, "EscrowAdded"), settled: only(log, "settle", "BountySettled") };
}

function engineCases(): SiteCase[] {
  let cached: ReturnType<typeof context> | undefined;
  const ctx = () => (cached ??= context());
  return [
    {
      site: "closedBound",
      direction: "Ceil",
      checks: () => [ctx().w1, ctx().w2].map((w, i) => ({ label: `window ${i + 1}`, actual: w.state.closedBound, parts: [[2n * w.H * w.E, w.R * WAD]] })),
    },
    {
      site: "windowLoss",
      direction: "Ceil",
      checks: () => [
        { label: "lossesYes", actual: ctx().state.lossesYes, parts: ctx().gainParts((w) => w.yesLoss) },
        { label: "lossesNo", actual: ctx().state.lossesNo, parts: ctx().gainParts((w) => w.noLoss) },
      ],
    },
    {
      site: "lockPartial",
      direction: "Ceil",
      checks: () => [C, D].map((who) => ({ label: who, actual: only(ctx().log, `release:${who}`, "UnfilledReleased").kept, parts: [ctx().partial(ctx().w2, who)] })),
    },
    {
      site: "guardScale",
      direction: "Floor",
      checks: () => guardChecks(),
    },
    {
      site: "lockFull",
      direction: "Ceil",
      checks: () => [
        ...[A, B].map((who) => ({ label: who, actual: only(ctx().log, `reveal:${who}`, "ForecastRevealed").lockFull, parts: [ctx().lock(ctx().w1, who)] })),
        ...[C, D].map((who) => ({ label: who, actual: only(ctx().log, `reveal:${who}`, "ForecastRevealed").lockFull, parts: [ctx().lock(ctx().w2, who)] })),
      ],
    },
    {
      site: "baseline",
      direction: "Floor",
      checks: () => {
        const { w1, w2 } = ctx();
        return [
          { label: "R < B: ((B - R) b + P) / B", actual: w1.closed.baselineAfterWad, parts: [[(w1.B - w1.R) * w1.b + w1.P, w1.B]] },
          { label: "R > B: P / R", actual: w2.closed.baselineAfterWad, parts: [[w2.P, w2.R]] },
        ];
      },
    },
    {
      site: "windowGain",
      direction: "Floor",
      checks: () => [
        { label: "gainsYes", actual: ctx().state.gainsYes, parts: ctx().gainParts((w) => w.yesGain) },
        { label: "gainsNo", actual: ctx().state.gainsNo, parts: ctx().gainParts((w) => w.noGain) },
      ],
    },
    {
      site: "windowMean",
      direction: "Floor",
      checks: () => [ctx().w1, ctx().w2].map((w, i) => ({ label: `window ${i + 1}`, actual: w.closed.meanWad, parts: [[w.P, w.R]] })),
    },
    {
      site: "forfeit",
      direction: "Ceil",
      checks: () => {
        const { world, log, w2 } = ctx();
        const c = world.engine.commitOf(MARKET, 2n, MISSED)!;
        return [{ label: "missed", actual: only(log, `release:${MISSED}`, "UnfilledReleased").kept, parts: [[c.deposit * w2.B, w2.R + c.request]] }];
      },
    },
    {
      site: "gainClaim",
      direction: "Floor",
      checks: () => {
        const { w1, w2, claim, kept, winnerGain } = ctx();
        return [
          { label: "R <= B (A)", actual: claim(A) - kept(A), parts: [winnerGain(w1, A)] },
          { label: "R > B (C)", actual: claim(C) - kept(C), parts: [winnerGain(w2, C)] },
        ];
      },
    },
    {
      site: "sponsorShare",
      direction: "Floor",
      checks: () => {
        const { log, settled, state } = ctx();
        return [S, S2].map((who) => ({ label: who, actual: only(log, `claimEscrow:${who}`, "SponsorClaimed").amount, parts: [[settled.sponsorRefund * state.escrowOf.get(who)!, state.escrow]] as [bigint, bigint][] }));
      },
    },
    {
      site: "allowanceScale",
      direction: "Floor",
      checks: () => RAIN_ALLOWANCES.map((B_t, i) => ({ label: `B_${i + 1}`, actual: ctx().added.allowances[i]!, parts: [[B_t * (RAIN_X_MIN + TOP_UP), RAIN_X_MIN]] as [bigint, bigint][] })),
    },
  ];
}

/** The solvency guard needs the escrow shrunk behind the engine's back (the guard cannot be reached by valid actions). */
function guardChecks(): Check[] {
  const { world, log } = play(undefined, Tamperable);
  (world.engine as Tamperable).shrinkEscrow(MARKET, 1n);
  world.env.finalize(MARKET, "YES");
  const events = world.engine.settle({ marketId: MARKET, now: CLOSE_AT + 1n });
  const guard = events.find((e) => e.name === "SolvencyGuardTriggered");
  assert.ok(guard && guard.name === "SolvencyGuardTriggered", "the escrow of 1 unit triggers the guard");
  const w1 = window(log, world, 1n);
  const w2 = window(log, world, 2n);
  const gain = (w: typeof w1, who: string): bigint => {
    const r = w.revealed.find((x) => x.who === who)!;
    return w.R <= w.B ? floorDiv(r.x * r.gainNum, W2) : floorDiv(r.x * r.gainNum * w.B, w.R * W2); // gainClaim, before the guard
  };
  return [
    [A, 1n, w1],
    [C, 2n, w2],
  ].map(([who, t, w]) => {
    const amount = world.engine.claimForecast({ marketId: MARKET, window: t as bigint, forecaster: who as string })[0]!;
    assert.ok(amount.name === "ForecastClaimed");
    const kept = world.engine.commitOf(MARKET, t as bigint, who as string)!.kept!;
    return { label: who as string, actual: amount.amount - kept, parts: [[gain(w as typeof w1, who as string) * guard.available, guard.gains]] as [bigint, bigint][] };
  });
}

// ------------------------------------------------------------------------------------------------ the formula cases

function formulaCases(): SiteCase[] {
  const f = formulas;
  const B1 = units("1000");
  const T = 3n;
  const x = 1_234_567_890_123_456_789_012n;
  const b = units("0.30") + 17n;
  const delta = units("0.15") + 3n;
  const phi = units("0.0002") + 3n;
  return [
    {
      // Risk term alone: the reserve 2 T B1 / W = 6,000 is exact for B1 = 1,000 shares.
      site: "escrowRisk",
      direction: "Ceil",
      checks: () => {
        const b0 = units("0.30") + 1n;
        const worst = (WAD - b0) * (WAD - b0);
        return [{ label: "risk", actual: f.escrowRequirement(b0, B1, T), parts: [[B1 * worst, W2]], plus: 2n * T * B1 / WAD }];
      },
    },
    {
      // Reserve term alone: at b0 = 50% the risk term B1 / 4 is exact for B1 divisible by 4.
      site: "escrowReserve",
      direction: "Ceil",
      checks: () => {
        const b1 = units("1000") + 4n;
        return [{ label: "reserve", actual: f.escrowRequirement(units("0.50"), b1, T), parts: [[2n * T * b1, WAD]], plus: b1 / 4n }];
      },
    },
    {
      site: "windowCap",
      direction: "Ceil",
      checks: () => {
        const allowance = units("1000") + 9n;
        return [{ label: "cap", actual: f.windowCap(allowance, b), parts: [[2n * allowance * (b > WAD - b ? b : WAD - b), WAD]] }];
      },
    },
    {
      site: "deposit",
      direction: "Ceil",
      checks: () => {
        const pu = WAD < b + delta ? WAD : b + delta;
        const pd = b - (b < delta ? b : delta);
        const lossUp = (pu - b) * (pu + b);
        const lossDown = (b - pd) * (2n * WAD - pd - b);
        return [{ label: "deposit", actual: f.deposit(x, b, delta, 0n), parts: [[x * (lossUp > lossDown ? lossUp : lossDown), W2]] }];
      },
    },
    { site: "fee", direction: "Ceil", checks: () => [{ label: "fee", actual: f.entryFee(x, phi), parts: [[phi * x, WAD]] }] },
    { site: "boundCommit", direction: "Ceil", checks: () => [{ label: "commit", actual: f.commitBound(x, delta), parts: [[2n * x * delta, WAD]] }] },
    { site: "boundReveal", direction: "Ceil", checks: () => [{ label: "reveal", actual: f.revealBound(x, delta + 11n), parts: [[2n * x * (delta + 11n), WAD]] }] },
    {
      site: "certainCostDrag",
      direction: "Floor",
      checks: () => {
        const allowance = units("1000") + 9n;
        const next = units("947") + 5n;
        const d = units("0.10") + 7n;
        return [{ label: "drag", actual: f.certainCost(allowance, next, d, 0n), parts: [[(allowance - next) * d * d, W2]] }];
      },
    },
    {
      site: "certainCostFee",
      direction: "Floor",
      checks: () => {
        const allowance = units("1000") + 9n;
        const next = units("947") + 5n;
        return [{ label: "fee", actual: f.certainCost(allowance, next, 0n, phi), parts: [[phi * (allowance + next), WAD]] }];
      },
    },
    {
      site: "contestedCostDrag",
      direction: "Floor",
      checks: () => {
        const allowance = units("1000") + 9n;
        const d = units("0.10") + 7n;
        return [{ label: "drag", actual: f.contestedCost(allowance, d, 0n), parts: [[allowance * d * d, W2]] }];
      },
    },
    {
      site: "contestedCostFee",
      direction: "Floor",
      checks: () => {
        const allowance = units("1000") + 9n;
        return [{ label: "fee", actual: f.contestedCost(allowance, 0n, phi), parts: [[phi * allowance, WAD]] }];
      },
    },
    {
      site: "boundReserve",
      direction: "Ceil",
      checks: () => {
        const rho = units("0.04");
        const s1 = units("1000");
        const year = 31_536_000n;
        const now = 123_456n;
        const s2 = s1 * 2n * year + 777n;
        return [{ label: "reserve", actual: f.boundReserve(rho, s1, s2, now, year), parts: [[rho * (s2 - now * s1), WAD * year]] }];
      },
    },
    {
      site: "boundValue",
      direction: "Ceil",
      checks: () => {
        const s1 = units("570") + 1n;
        const reserve = units("80") + 3n;
        const price = units("1.0816") + 5n;
        return [{ label: "value", actual: f.boundValue(s1, reserve, price, WAD), parts: [[(s1 + reserve) * price, WAD]] }];
      },
    },
  ];
}

// ------------------------------------------------------------------------------------------------ the table

/** The seven sites that had no numeric vector before this round come first. */
const FIRST = ["closedBound", "windowCap", "escrowRisk", "escrowReserve", "guardScale", "lockPartial", "windowLoss"] as const;
const ALL = [...engineCases(), ...formulaCases()].sort((p, q) => {
  const rank = (site: RoundingSite) => (FIRST as readonly string[]).indexOf(site);
  return (rank(p.site) < 0 ? 99 : rank(p.site)) - (rank(q.site) < 0 ? 99 : rank(q.site));
});

test("every rounding site has exactly one numeric case, and the seven that had no vector come first", () => {
  assert.deepEqual([...ALL.map((c) => c.site)].sort(), (Object.keys(ROUNDING_SITES) as RoundingSite[]).sort());
  assert.equal(new Set(ALL.map((c) => c.site)).size, 25);
  assert.deepEqual(ALL.slice(0, 7).map((c) => c.site).sort(), [...FIRST].sort());
});

for (const c of ALL) {
  test(`rounding site ${c.site} (${c.direction}): the engine's integer is the spec formula's, rounded ${c.direction === "Ceil" ? "up" : "down"}`, () => {
    assert.equal(ROUNDING_SITES[c.site].direction, c.direction, "the table states the spec's direction");
    const checks = c.checks();
    assert.ok(checks.length > 0);
    for (const check of checks) {
      let expected = check.plus ?? 0n;
      for (const [num, den] of check.parts) {
        assert.ok(den > 0n && num % den !== 0n, `${c.site} ${check.label}: the quotient ${num} / ${den} must be fractional for the case to tell the directions apart`);
        expected += c.direction === "Ceil" ? ceilDiv(num, den) : floorDiv(num, den);
      }
      assert.equal(check.actual, expected, `${c.site} ${check.label}`);
    }
  });
}
