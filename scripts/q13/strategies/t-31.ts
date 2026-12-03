// T-31 (spec 8.2, I-1): an insider forecaster in an oversubscribed window (plan section 3).
//
// One window. `honest` forecasters each request the whole allowance and report b_0 plus an edge of `honestEdgePoints` (their
// honest, modest belief), and one insider that is certain of the outcome (q = 1: YES, q = 0: NO) requests the whole allowance
// too and reports its certainty. The window is oversubscribed, so every request is scaled to B_1 over the revealed total: the
// insider takes from the escrow and scales the honest forecasters down. The insider's take is its net from the bounty (its
// payout beyond the lock it gets back, from the claim events), read at the outcome it is certain of.
//
// The cap is exact (criteria.json, `escrow`, zero tolerance): the take is at most X. The scale-down is reported: the fill of an
// honest request with and without the insider, and their net in both runs. The registration fee is not part of the take (it
// is a cost of the identity, not of the bounty), so the like-for-like figure is the one the spec's "at most X" is about.

import { toUnits, exactText, inShares, ratioText, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt, ownGain, playSponsored, type SponsoredConfig, type SponsoredPlay } from "./g2-arena.ts";
import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-31";

export interface Cell {
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  /** 1 to 10. */
  readonly honest: number;
  /** 0 or 1: the insider's certainty q. */
  readonly certainty: 0 | 1;
  /** The honest forecasters' report is b_0 plus this many points (default 5). */
  readonly honestEdgePoints: string;
  /** What each honest forecaster requests, in shares (default B_1, the whole allowance). A request of 1 base unit leaves the insider filled in full, where the cap binds. */
  readonly honestRequest?: string | undefined;
}

export function cellOf(over: Partial<Cell> & Pick<Cell, "honest" | "certainty">): Cell {
  return { firstAllowance: "1000", baselineProbability: "0.50", entryFeeRate: "0.0002", honestEdgePoints: "5", ...over };
}

/** The sweep of plan section 3: q in {0, 1}, 1 to 10 honest forecasters, B_1. */
export function* cells(options: { firstAllowances?: readonly string[]; honest?: readonly number[]; certainties?: readonly (0 | 1)[]; baselines?: readonly string[] } = {}): Generator<Cell> {
  for (const firstAllowance of options.firstAllowances ?? ["1000", "40000"])
    for (const baselineProbability of options.baselines ?? ["0.50"])
      for (const honest of options.honest ?? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        for (const certainty of options.certainties ?? [0, 1] as const) yield cellOf({ firstAllowance, baselineProbability, honest, certainty });
}

export function cellId(cell: Cell): string {
  const request = cell.honestRequest === undefined ? "" : `/req=${cell.honestRequest}`;
  return `T-31/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/n=${cell.honest}/q=${cell.certainty}${request}`;
}

const INSIDER = 0;

function reportOf(cell: Cell): string {
  const b0 = toUnits(cell.baselineProbability);
  const edge = toUnits(cell.honestEdgePoints) / 100n;
  return exactText(b0 + edge);
}

function configOf(cell: Cell, withInsider: boolean): SponsoredConfig {
  const plays: SponsoredPlay[] = [];
  if (withInsider) plays.push({ id: INSIDER, window: 1, request: cell.firstAllowance, report: cell.certainty === 1 ? "1" : "0", band: "1" });
  for (let i = 0; i < cell.honest; i++) plays.push({ id: i + 1, window: 1, request: cell.honestRequest ?? cell.firstAllowance, report: reportOf(cell) });
  return { b0: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, allowances: [cell.firstAllowance], plays, identities: cell.honest + 1 };
}

export function run(cell: Cell): StrategyRun {
  if (cell.honest < 1 || cell.honest > 10) throw new RangeError("T-31 sweeps 1 to 10 honest forecasters");
  const outcome = cell.certainty === 1 ? "YES" : "NO";
  const withInsider = playSponsored(configOf(cell, true), outcome);
  const without = playSponsored(configOf(cell, false), outcome);
  const honestIds = Array.from({ length: cell.honest }, (_, i) => i + 1);
  // The cap is on what the insider takes from the escrow: what its claims pay beyond the lock it gets back (the gross take).
  // Its entry fee is a cost of the forecast, not part of what it takes, so the net after the fee is reported beside it.
  const take = ownGain(withInsider, INSIDER);
  const net = withInsider.arena.net([INSIDER]);
  const fee = withInsider.arena.feesPaid([INSIDER]);
  const sponsorCost = withInsider.escrow - withInsider.settled.sponsorRefund;
  const view = withInsider.arena.view();
  const window = view.windows[0]!;
  const allowance = view.allowances[0]!;
  const fill = (revealed: bigint): Rational => Rational.of(allowance < revealed ? allowance : revealed, revealed);
  const honestWith = withInsider.arena.net(honestIds);
  const honestWithout = without.arena.net(honestIds);
  const facts: Facts = {
    firstAllowance: cell.firstAllowance,
    baselineProbability: cell.baselineProbability,
    entryFeeRate: cell.entryFeeRate,
    honest: String(cell.honest),
    certainty: String(cell.certainty),
    honestRequest: cell.honestRequest ?? cell.firstAllowance,
  };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net: { bounty: take, trade: 0n, fees: fee, forfeits: 0n, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance: toUnits(cell.firstAllowance),
    facts,
    ruleInputs: { escrow: inShares(withInsider.escrow) },
    chargeRegistration: false,
    invariantViolations: withInsider.settled.sponsorRefund > withInsider.escrow ? 1 : 0,
  });
  const fillWithout = (() => {
    const w = without.arena.view().windows[0]!;
    return fill(w.revealed);
  })();
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      escrow: exactText(withInsider.escrow),
      /** The insider's gross take from the escrow at its certain outcome (the claims beyond its lock): the take the cap is about. */
      insiderTake: exactText(take),
      insiderGain: exactText(ownGain(withInsider, INSIDER)),
      /** The same after its entry fee, and the fee. */
      insiderNet: exactText(net),
      insiderFee: exactText(fee),
      /** What the escrow paid out to every winner together: X less the sponsor's refund. */
      sponsorCost: exactText(sponsorCost),
      insiderFill: ratioText(fill(window.revealed), 6).replace(/0+$/, "").replace(/\.$/, ""),
      honestFillWith: ratioText(fill(window.revealed), 6).replace(/0+$/, "").replace(/\.$/, ""),
      honestFillWithout: ratioText(fillWithout, 6).replace(/0+$/, "").replace(/\.$/, ""),
      honestNetWith: exactText(honestWith),
      honestNetWithout: exactText(honestWithout),
      /** The honest forecasters' loss of net to the insider's presence, in base units of shares as a decimal. */
      honestScaleDownNet: exactText(honestWithout - honestWith),
    },
    calls: { ...withInsider.arena.calls },
    shadowChecks: withInsider.arena.shadowChecks() + without.arena.shadowChecks(),
  };
}
