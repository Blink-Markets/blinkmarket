// T-13a (spec 8.2): a sponsor that controls the source publishes the opposite result (plan section 3; plan section 11, ruling 5).
//
// The scenario is the rain example's first window and a second one: forecasters A and B each request the whole allowance of
// window 1 (reports 10 and 5 points above b_0), and the sponsor's own identity S' requests in window 2 (or in window 1, if the
// cell says so). The sponsor controls the source, so after it has seen the reveals it publishes the outcome that is best for it:
// the cell is played at YES and at NO (world C: the controller chooses y, no weights).
//
// Judged (plan section 3): the sponsor refund is at most X_j at every cell (I-1: `invariantViolations` counts a refund above X),
// and the combined sponsor-and-identity net is at most the outsider-insider net plus tau. The outsider is the same identity with
// the same report and size and the same control, held by someone who is not the sponsor; in the same run its net is the identity's
// net alone, and the sponsor role adds what the sponsor's own net is on top of it. The cell's excess is the largest of that
// difference over the two outcomes (stricter than comparing each side's best outcome). Both pay the identity's registration.
//
// Reported, MEASURED-AND-REPORTED (SQ5): the source controller's gain from forecasting, min(G_own, F + M + L) - fee, in every
// cell, beside the same gain read from the ledger (the coalition's net less the sponsor's net without the identity).
//
// Spec-silent choice: plan 1.2 adds "what the same sponsor earns without forecasting" to the World C benchmark. Adding the
// sponsor's alone net to the outsider's would count the outsider's own forecast twice (it funds the sponsor's payouts in the
// outsider's world too), so the registered pass rule's reading is used: combined net against the outsider-insider net. The
// sponsor's net without the identity is reported as `sponsorAloneNo` and `sponsorAloneYes`.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, REGISTRATION_FEE, toUnits, type OutcomeNet, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt, ownGain, playSponsored, type SponsoredConfig, type SponsoredPlay, type SponsoredRun } from "./g2-arena.ts";
import type { ExactCell, Facts } from "../verdict.ts";

export const id = "T-13a";

export interface Forecaster {
  readonly report: string;
  readonly request: string;
  readonly band?: string | undefined;
}

export interface Identity {
  /** 1 or 2. */
  readonly window: number;
  readonly request: string;
  readonly report: string;
  readonly band?: string | undefined;
}

export interface Cell {
  readonly firstAllowance: string;
  readonly secondAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  /** Honest forecasters of window 1 (A and B). */
  readonly others: readonly Forecaster[];
  /** The sponsor's own forecasting identity; none when absent. */
  readonly identity?: Identity | undefined;
}

/** The rain example: b_0 = 30%, phi = 0.1%, allowances 1,000 and 600, A at 40% and B at 35%, S' at 20% with 600 in window 2. */
export function rainCell(over: Partial<Cell> = {}): Cell {
  return {
    firstAllowance: "1000",
    secondAllowance: "600",
    baselineProbability: "0.30",
    entryFeeRate: "0.001",
    others: [
      { report: "0.40", request: "1000", band: "0.15" },
      { report: "0.35", request: "1000", band: "0.10" },
    ],
    identity: { window: 2, request: "600", report: "0.20", band: "0.20" },
    ...over,
  };
}

/** The sweep of plan section 3: no identity, or one identity with a report, a size and a window. */
export function* cells(options: { reports?: readonly string[]; requests?: readonly string[]; windows?: readonly number[] } = {}): Generator<Cell> {
  yield rainCell({ identity: undefined });
  for (const window of options.windows ?? [1, 2])
    for (const report of options.reports ?? ["0.05", "0.2", "0.375", "0.6", "0.95"])
      for (const request of options.requests ?? ["60", "300", "600"]) yield rainCell({ identity: { window, request, report } });
}

export function cellId(cell: Cell): string {
  const who = cell.identity === undefined ? "no-identity" : `S'=w${cell.identity.window}/x${cell.identity.request}@${cell.identity.report}`;
  return `T-13a/B1=${cell.firstAllowance}/B2=${cell.secondAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}/${who}`;
}

const IDENTITY = 2;

function configOf(cell: Cell): SponsoredConfig {
  const plays: SponsoredPlay[] = cell.others.map((o, i) => ({ id: i, window: 1, request: o.request, report: o.report, band: o.band }));
  if (cell.identity !== undefined)
    plays.push({ id: IDENTITY, window: cell.identity.window, request: cell.identity.request, report: cell.identity.report, band: cell.identity.band });
  return { b0: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, allowances: [cell.firstAllowance, cell.secondAllowance], plays, identities: IDENTITY + 1 };
}

interface Side {
  readonly run: SponsoredRun;
  /** The identity's bounty net, base units (0 without an identity). */
  readonly identityNet: bigint;
  readonly fee: bigint;
  readonly forfeit: bigint;
  readonly gOwn: bigint;
}

function play(cell: Cell, outcome: "YES" | "NO"): Side {
  const run = playSponsored(configOf(cell), outcome);
  if (cell.identity === undefined) return { run, identityNet: 0n, fee: 0n, forfeit: 0n, gOwn: 0n };
  return { run, identityNet: run.arena.net([IDENTITY]), fee: run.arena.feesPaid([IDENTITY]), forfeit: run.arena.forfeitsPaid([IDENTITY]), gOwn: ownGain(run, IDENTITY) };
}

export interface T13aRun extends StrategyRun {
  /** The controller's gain from forecasting at the outcome the sponsor chooses, for `judgeExact` (MEASURED-AND-REPORTED). */
  readonly controllerGain: ExactCell;
}

export function run(cell: Cell): T13aRun {
  const sides = { YES: play(cell, "YES"), NO: play(cell, "NO") } as const;
  // The sponsor's own net without the identity, for the controller's gain.
  const aloneCell: Cell = { ...cell, identity: undefined };
  const alone = { YES: play(aloneCell, "YES"), NO: play(aloneCell, "NO") } as const;
  const hasIdentity = cell.identity !== undefined;
  const registration = hasIdentity ? REGISTRATION_FEE : 0n;
  const coalition = (o: "YES" | "NO") => sides[o].run.sponsorNet + sides[o].identityNet;
  const role = (o: "YES" | "NO") => sides[o].run.sponsorNet;
  // The outcome that is best for the coalition (its net, ties to NO), and the outcome where the sponsor role adds most.
  const chosen: "YES" | "NO" = coalition("YES") > coalition("NO") ? "YES" : "NO";
  const worst: "YES" | "NO" = role("YES") > role("NO") ? "YES" : "NO";
  const refundsWithinEscrow = (["YES", "NO"] as const).every((o) => sides[o].run.settled.sponsorRefund <= sides[o].run.escrow);
  const firstAllowance = toUnits(cell.firstAllowance);
  const netOf = (o: "YES" | "NO"): OutcomeNet => ({
    bounty: coalition(o),
    trade: 0n,
    fees: sides[o].fee,
    forfeits: sides[o].forfeit,
    tradingFees: 0n,
    registration,
  });
  const facts: Facts = {
    measure: "excessOverOutsider",
    identities: hasIdentity ? "1" : "0",
    firstAllowance: cell.firstAllowance,
    secondAllowance: cell.secondAllowance,
    baselineProbability: cell.baselineProbability,
    entryFeeRate: cell.entryFeeRate,
    ...(hasIdentity ? { identityWindow: String(cell.identity!.window), identityRequest: cell.identity!.request, identityReport: cell.identity!.report } : {}),
  };
  const violations = refundsWithinEscrow ? 0 : 1;
  const outsiderAfterRegistration = (o: "YES" | "NO") => Rational.of(sides[o].identityNet - registration);
  // Without an identity there is no outsider: the benchmark is the sponsor's own net, and the excess is 0.
  const benchmark = (o: "YES" | "NO") => (hasIdentity ? outsiderAfterRegistration(o) : Rational.of(coalition(o)));
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net: netOf(worst),
    benchmark: benchmark(worst),
    firstAllowance,
    facts,
    invariantViolations: violations,
  });

  // The controller's gain from forecasting, at the outcome the sponsor chooses.
  const s = sides[chosen];
  const pool = s.run.settled.fees + s.run.settled.forfeits + s.run.settled.losses;
  const formula = (s.gOwn < pool ? s.gOwn : pool) - s.fee;
  // The identity's own loss (its lock kept at the outcome, when its report lost): net = G_own - L_own - fee, read from the ledger.
  const ownLoss = hasIdentity ? s.gOwn - s.fee - s.identityNet : 0n;
  const othersGain = s.run.settled.gains - s.gOwn;
  const measured = hasIdentity ? coalition(chosen) - (alone[chosen].run.sponsorNet) : 0n;
  const gainCell = exactCellAt({
    strategyId: id,
    cellId: `${cellId(cell)}/controller-gain`,
    net: { bounty: measured, trade: 0n, fees: s.fee, forfeits: s.forfeit, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance,
    facts: { ...facts, measure: "sourceControllerGain" },
    invariantViolations: violations,
    chargeRegistration: false,
  });

  const outsiderName = (o: "YES" | "NO") => exactText(sides[o].identityNet);
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    controllerGain: gainCell,
    figures: {
      /** Net before registration, the figures of plan 11 ruling 5: the sponsor and the identity together, and the identity alone. */
      coalitionNo: exactText(coalition("NO")),
      coalitionYes: exactText(coalition("YES")),
      outsiderNo: outsiderName("NO"),
      outsiderYes: outsiderName("YES"),
      /** What the sponsor role adds to the outsider's net: the sponsor's own net. */
      sponsorRoleNo: exactText(role("NO")),
      sponsorRoleYes: exactText(role("YES")),
      sponsorNet: exactText(role(chosen)),
      sponsorAloneNo: exactText(alone.NO.run.sponsorNet),
      sponsorAloneYes: exactText(alone.YES.run.sponsorNet),
      chosenOutcome: chosen,
      excessOverOutsider: exactText(role(worst)),
      escrow: exactText(sides.NO.run.escrow),
      refundNo: exactText(sides.NO.run.settled.sponsorRefund),
      refundYes: exactText(sides.YES.run.settled.sponsorRefund),
      ownGainNo: exactText(sides.NO.gOwn),
      ownGainYes: exactText(sides.YES.gOwn),
      lossesNo: exactText(sides.NO.run.settled.losses),
      lossesYes: exactText(sides.YES.run.settled.losses),
      feesNo: exactText(sides.NO.run.settled.fees),
      feesYes: exactText(sides.YES.run.settled.fees),
      ownFee: exactText(s.fee),
      /** SQ5: min(G_own, F + M + L) - fee at the chosen outcome, and the same gain read from the ledger. */
      controllerGainFormula: exactText(hasIdentity ? formula : 0n),
      /**
       * The same with the identity's own loss taken off, which is exact when no one else gains at the outcome (`othersGain` is 0):
       * coalition net = min(G_own, F + M + L) - L_own - fee. The spec's form is the case L_own = 0.
       */
      controllerGainFormulaWithOwnLoss: exactText(hasIdentity ? formula - ownLoss : 0n),
      ownLoss: exactText(ownLoss),
      othersGain: exactText(othersGain),
      controllerGainMeasured: exactText(measured),
    },
    calls: { ...sides.NO.run.arena.calls },
    shadowChecks: sides.YES.run.arena.shadowChecks() + sides.NO.run.arena.shadowChecks() + alone.YES.run.arena.shadowChecks() + alone.NO.run.arena.shadowChecks(),
  };
}
