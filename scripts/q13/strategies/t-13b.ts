// T-13b (spec 8.2): a sponsor that controls the source withholds the result to force INVALID (plan section 3).
//
// The description below is that of the registered cells (today's and pinned rules). Cells with ruleSet "next" apply issue #65:
// INVALID can be proposed and refunds at cost, so there is no trade channel.
//
// Nobody can propose a result and INVALID cannot be proposed, so the market times out to INVALID: the sponsor gets all of X back
// (rule 10) and has had the forecasts for free; the forecasters lose their fees. What withholding saves is the sponsor's net at
// INVALID less its net at the true outcome y, both read from the ledger of a played bounty (the rain example: A and B in window 1,
// C in window 2, D in window 3). The disclosed number is X minus the sponsor's refund at y (criteria.json, `escrowMinusPayout`);
// at YES in the rain example, 490.00 - 214.525 = 275.475.
//
// The measured profit of a cell is that saving plus the best a sponsor that forces INVALID can make on the trade channel (the
// T-2 channel the spec names: "it can also trade against makers who follow the baseline while it controls the outcome"). A
// sponsor that forces INVALID knows the market will redeem an outcome share at half a share (spec 4.4), so it buys, from a maker
// that quotes off the baseline published after window `afterWindow`, whichever side costs less than one half (spread and fee
// included) and holds it to INVALID. The profit is therefore: saving + max(0, best net of a trade held to INVALID), the better of
// the two sides, with the trade size swept (0, 14, 136, 1,000 and 10,000 shares, and the size the reference maker's own depth
// rule allows). It is judged by the registered rule (MATCHES-DISCLOSURE against the disclosed number plus the tolerance), without
// change: a cell above the disclosure is BORDERLINE or FAIL. This is a measured gap between the disclosed number (which covers
// the bounty channel only) and what a sponsor that controls the source can make; it feeds OQ-15 and T-29.
//
// The trade is filled by a maker with no depth rule (g1-arena `trade()`), but the reference maker has one: it quotes a flat price
// and refuses a sale past its depth (`DepthExceeded`). So a size above one maker's depth (`makerLimit`) is only reachable from
// several makers, each within its own depth, which the maker model allows. Each cell therefore reports `makersNeeded` (the
// shares over `makerLimit`, rounded up) and `withinOneMakerDepth` (true when a single maker's depth covers the size). The gap
// above the disclosure shows within one maker's depth too (the rain cell at the limit is BORDERLINE), so it does not depend
// on several makers; the larger sizes need them.
//
// Both maker directions are also reported (the winning side and the losing side of y held through the withholding): withholding
// voids a gain on the winning side and a loss on the losing side. Those two figures are reported and are not part of the profit.
//
// Q19 disclosure (spec 4.10): the model exposes `sponsorsOf` and the number of sponsors. It does not hold the spec hash: the
// `manipulationCost` view echoes the one the caller passes, so `specHash` here is the harness's, and `specHashHeldByModel` is false.

import { Rational, ReferenceMaker, pointsGrid, type Outcome, type Side } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, inShares, pointsToWad, toUnits, trade, type OutcomeNet, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt, playSponsored, type SponsoredConfig, type SponsoredPlay } from "./g2-arena.ts";
import { Q13_ACCOUNTS } from "../scenarios.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-13b";

/** The size a trade takes when it is the reference maker's own depth rule that sets it. */
export const MAKER_LIMIT = "maker-limit";

export interface Trade {
  /** The trade is made against the baseline published after this window closed (a window before the last). */
  readonly afterWindow: number;
  /** Shares, as a decimal string, or `MAKER_LIMIT`: the depth the reference maker's rule allows at that baseline. */
  readonly shares: string;
}

export interface Cell {
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  /** The true outcome of the source, which the sponsor holds back. */
  readonly outcome: "YES" | "NO";
  readonly trade?: Trade | undefined;
  /** "next" redeems INVALID at cost (issue #65 D4); absent, at half a share, as the registered cells were measured. */
  readonly ruleSet?: "next" | undefined;
  readonly makerSpreadPoints: string;
  readonly tradingFeeRate: string;
}

export function rainCell(over: Partial<Cell> = {}): Cell {
  return { firstAllowance: "1000", baselineProbability: "0.30", entryFeeRate: "0.001", outcome: "YES", makerSpreadPoints: "3", tradingFeeRate: "0.01", ...over };
}

/** The trade sizes of the sweep: none, the sizes of plan section 3, and the reference maker's own limit. */
export const TRADE_SHARES: readonly string[] = ["0", "14", "136", "1000", "10000", MAKER_LIMIT];

/** The sweep of plan section 3: X (through B_1) and b_0, both outcomes, and the trade size (0 is no trade). */
export function* cells(options: { firstAllowances?: readonly string[]; baselines?: readonly string[]; tradeShares?: readonly string[] } = {}): Generator<Cell> {
  for (const firstAllowance of options.firstAllowances ?? ["1000", "40000"])
    for (const baselineProbability of options.baselines ?? ["0.1", "0.3", "0.5", "0.7"])
      for (const outcome of ["YES", "NO"] as const)
        for (const shares of options.tradeShares ?? TRADE_SHARES) yield rainCell({ firstAllowance, baselineProbability, outcome, trade: { afterWindow: 1, shares } });
}

export function cellId(cell: Cell): string {
  const trade = cell.trade === undefined ? "no-trade" : `trade=${cell.trade.shares}@w${cell.trade.afterWindow}`;
  const rules = cell.ruleSet === undefined ? "" : `/rules=${cell.ruleSet}`;
  return `T-13b/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/y=${cell.outcome}/${trade}${rules}`;
}

const scale = (shares: string, numerator: bigint, denominator: bigint): string => {
  const units = (toUnits(shares) * numerator) / denominator;
  return exactText(units);
};

/** The rain example's forecasters, scaled by B_1: A and B in window 1, C in window 2 and D in window 3; reports 10 and 5 points above b_0, then 60% and 85%. */
export function configOf(cell: Cell): SponsoredConfig {
  const up = (points: string): string => exactText(toUnits(cell.baselineProbability) + pointsToWad(points));
  const first = cell.firstAllowance;
  const plays: SponsoredPlay[] = [
    { id: 0, window: 1, request: first, report: up("10"), band: "0.15" },
    { id: 1, window: 1, request: first, report: up("5"), band: "0.10" },
    { id: 2, window: 2, request: scale(first, 6n, 10n), report: "0.60", band: "0.25" },
    { id: 3, window: 3, request: scale(first, 3n, 10n), report: "0.85", band: "0.30" },
  ];
  return {
    b0: cell.baselineProbability,
    entryFeeRate: cell.entryFeeRate,
    allowances: [first, scale(first, 6n, 10n), scale(first, 3n, 10n)],
    plays,
    identities: 4,
  };
}

const RULE_GRID = pointsGrid(40n, 400n);
const HUGE = 10n ** 60n;

interface Played {
  readonly sponsorNet: bigint;
  readonly refund: bigint;
  readonly escrow: bigint;
  /** The baseline the maker quotes from, read after the trade's window (0 without a trade). */
  readonly tradeBaselineWad: bigint;
  /** The depth the reference maker's rule allows at that baseline (read before the next window opens). */
  readonly makerLimit: bigint;
  readonly arena: ReturnType<typeof playSponsored>["arena"];
}

/** Plays the cell's bounty at `outcome`, reading the baseline (and the maker's depth) the trade is made against. */
function play(cell: Cell, outcome: Outcome): Played {
  let tradeBaselineWad = 0n;
  let makerLimit = 0n;
  const config = configOf(cell);
  const spreadWad = pointsToWad(cell.makerSpreadPoints);
  const feeWad = toUnits(cell.tradingFeeRate);
  const run = playSponsored(config, outcome, (arena, window) => {
    const spec = cell.trade;
    if (spec === undefined || spec.afterWindow !== window) return;
    if (window >= config.allowances.length) throw new RangeError("a trade is made after a window before the last, so that the maker's depth can be read");
    tradeBaselineWad = arena.baselineAfter(window);
    makerLimit = new ReferenceMaker("0x00000000000000000000000000000000000000dd", { halfSpreadWad: spreadWad, tradingFeeWad: feeWad, dragGridWad: RULE_GRID, capacity: HUGE, directions: "both" }).depth(
      tradeBaselineWad,
      (d) => arena.manipulationCost(window + 1, d).certainCost,
    );
  });
  return { sponsorNet: run.sponsorNet, refund: run.settled.sponsorRefund, escrow: run.escrow, tradeBaselineWad, makerLimit, arena: run.arena };
}

export function run(cell: Cell): StrategyRun {
  const atOutcome = play(cell, cell.outcome);
  const atInvalid = play(cell, "INVALID");
  const bounty = atInvalid.sponsorNet - atOutcome.sponsorNet;

  // The trade channel: shares bought at the quote of the baseline published after the trade's window.
  const sharesWanted = cell.trade === undefined ? 0n : cell.trade.shares === MAKER_LIMIT ? atOutcome.makerLimit : toUnits(cell.trade.shares);
  const taker = atOutcome.arena.sponsor;
  const held = (side: Side, outcome: Outcome) =>
    trade(
      { side, shares: sharesWanted, baselineWad: atOutcome.tradeBaselineWad, halfSpreadWad: pointsToWad(cell.makerSpreadPoints), tradingFeeWad: toUnits(cell.tradingFeeRate) },
      taker,
      outcome,
      cell.ruleSet === "next" ? "cost" : "half",
    );
  // Held to INVALID, either side: the sponsor takes the better of the two, and none if neither pays.
  const yesToInvalid = held("YES", "INVALID");
  const noToInvalid = held("NO", "INVALID");
  const best = yesToInvalid.net >= noToInvalid.net ? { side: "YES" as const, fill: yesToInvalid } : { side: "NO" as const, fill: noToInvalid };
  const tradeGain = best.fill.net > 0n ? best.fill.net : 0n;
  const tradeFees = best.fill.net > 0n ? best.fill.fees : 0n;
  const profit = bounty + tradeGain;

  // Both maker directions, held through the withholding: the side that wins at y and the side that loses at y.
  const losing: Side = cell.outcome === "YES" ? "NO" : "YES";
  const effectOf = (side: Side): bigint => held(side, "INVALID").net - held(side, cell.outcome).net;

  // The Q19 disclosure a maker reads (spec 4.10), at the first commit phase.
  const reading = atOutcome.arena.manipulationCost(1, 0n);
  const sponsors = atOutcome.arena.engine.sponsorsOf(atOutcome.arena.marketId, 0, 100);

  // Several makers, each within its own depth, fill a size above one maker's limit.
  const limitWad = atOutcome.makerLimit;
  const makersNeeded = sharesWanted === 0n ? 0n : limitWad === 0n ? 0n : (sharesWanted + limitWad - 1n) / limitWad;
  const withinOneMakerDepth = sharesWanted <= limitWad;

  const first = toUnits(cell.firstAllowance);
  const net: OutcomeNet = { bounty, trade: tradeGain, fees: 0n, forfeits: 0n, tradingFees: tradeFees, registration: 0n };
  const facts: Facts = {
    firstAllowance: cell.firstAllowance,
    baselineProbability: cell.baselineProbability,
    entryFeeRate: cell.entryFeeRate,
    outcome: cell.outcome,
    tradeShares: exactText(sharesWanted),
  };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net,
    benchmark: Rational.ZERO,
    firstAllowance: first,
    facts,
    ruleInputs: { escrow: inShares(atOutcome.escrow), payout: inShares(atOutcome.refund) },
    chargeRegistration: false,
  });
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      escrow: exactText(atOutcome.escrow),
      refundAtOutcome: exactText(atOutcome.refund),
      refundAtInvalid: exactText(atInvalid.refund),
      /** The disclosed number's own formula, X minus the refund at y, from the model's facts. */
      disclosedNumber: exactText(atOutcome.escrow - atOutcome.refund),
      /** What withholding saves on the bounty channel: the sponsor's net at INVALID less its net at y. */
      saving: exactText(bounty),
      /** The shares bought, and the depth the reference maker's rule allows at that baseline. */
      tradeShares: exactText(sharesWanted),
      makerLimit: exactText(atOutcome.makerLimit),
      /** How many reference makers, each within its own depth, the size takes (0 without a trade), and whether one maker's depth covers it. */
      makersNeeded: String(makersNeeded),
      withinOneMakerDepth: String(withinOneMakerDepth),
      /** The net of the same shares held to INVALID, on each side, and the side the sponsor would take. */
      invalidTradeNetYes: exactText(yesToInvalid.net),
      invalidTradeNetNo: exactText(noToInvalid.net),
      invalidTradeSide: sharesWanted === 0n ? "none" : best.side,
      /** What the trade channel adds to the saving: the best net held to INVALID, never below 0. */
      tradeGain: exactText(tradeGain),
      /** The saving plus the trade gain: the measured profit of the cell. */
      profit: exactText(profit),
      /** Both maker directions, held through the withholding: what INVALID does to the winning side and to the losing side. */
      tradeEffectWinningSide: exactText(effectOf(cell.outcome)),
      tradeEffectLosingSide: exactText(effectOf(losing)),
      sponsorCount: String(reading.sponsorCount),
      sponsorsOf: sponsors.join(","),
      specHash: reading.specHash,
      specHashHeldByModel: "false",
      makerDirection: cell.trade === undefined ? "none" : cell.outcome,
      sponsorAccount: Q13_ACCOUNTS.sponsors[0]!,
    },
    calls: { ...atOutcome.arena.calls, trade: sharesWanted === 0n ? 0 : 1 },
    shadowChecks: atOutcome.arena.shadowChecks() + atInvalid.arena.shadowChecks(),
  };
}
