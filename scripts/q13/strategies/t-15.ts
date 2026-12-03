// T-15 (spec 8.2): a sponsor forecasts on its own question (plan section 3; World I of plan 1.2).
//
// The sponsor has a forecasting identity on its own bounty: it commits a request and a report in window 1 (and, if the cell asks
// for a correction, corrects the baseline back to b_0 in window 2). It may be informed (the true chance q differs from b_0) or
// not (q = b_0, world N). A rival honest forecaster that knows q may be in window 1 as well.
//
// The sponsor's total net is its own net (refund less X, read from the ledger) plus its identity's net, in expectation over the
// outcome with the true chance q. The benchmark is an ordinary forecaster with the same information (World I): the same
// identity, held by someone who is not the sponsor, playing the best honest strategy: reports of q in any subset of the windows
// it can play, with request sizes chosen per window on a grid. Both are charged the identity's registration fee. The cell's
// excess is the sponsor's total net minus that benchmark's net; burning means the sponsor pays for its own drag, so the
// sponsor's own net (never above 0, I-1) can only lower the total.
//
// Spec-silent choices: the grid of honest sizes is B_t / 100, B_t / 2 and B_t (and no commit); the rival, when present, requests
// B_1 in window 1 and reports q.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { exactCellOf, exactText, expectedNet, rationalOf, toUnits, type OutcomeNet, type StrategyRun, REGISTRATION_FEE } from "./g1-arena.ts";
import { playSponsored, type SponsoredConfig, type SponsoredPlay } from "./g2-arena.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-15";

export interface Cell {
  readonly baselineProbability: string;
  /** The true chance of YES. Equal to the baseline in world N, different in world I. */
  readonly trueProbability: string;
  readonly entryFeeRate: string;
  readonly firstAllowance: string;
  /** B_2 as a share of B_1, 9/10, used only when the cell has a correction. */
  readonly report: string;
  readonly request: string;
  readonly rival: boolean;
  /** Correct the baseline back to b_0 with the whole of B_2 in window 2. */
  readonly correction: boolean;
}

export function cellOf(over: Partial<Cell> & Pick<Cell, "baselineProbability" | "trueProbability" | "report" | "request">): Cell {
  return { entryFeeRate: "0.0002", firstAllowance: "1000", rival: false, correction: false, ...over };
}

export const grid = {
  worlds: [
    { baselineProbability: "0.3", trueProbability: "0.375" },
    { baselineProbability: "0.5", trueProbability: "0.55" },
    { baselineProbability: "0.5", trueProbability: "0.6" },
    { baselineProbability: "0.3", trueProbability: "0.85" },
    { baselineProbability: "0.5", trueProbability: "0.5" },
  ],
  requests: ["10", "250", "1000"],
  reports: ["0.2", "0.4", "0.55", "0.7", "0.9"],
};

/** The sweep of plan section 3: informed or not, a report and a size. */
export function* cells(
  options: { worlds?: readonly { baselineProbability: string; trueProbability: string }[]; requests?: readonly string[]; reports?: readonly string[] } = {},
): Generator<Cell> {
  for (const world of options.worlds ?? grid.worlds)
    for (const report of options.reports ?? grid.reports)
      for (const request of options.requests ?? grid.requests) yield cellOf({ ...world, report, request });
}

export function cellId(cell: Cell): string {
  return `T-15/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/q=${cell.trueProbability}/phi=${cell.entryFeeRate}/x=${cell.request}@${cell.report}/${cell.rival ? "rival" : "alone"}/${cell.correction ? "corrected" : "no-correction"}`;
}

const secondAllowance = (first: string): string => {
  const units = (toUnits(first) * 9n) / 10n;
  return exactText(units);
};

const IDENTITY = 0;
const RIVAL = 1;

function configOf(cell: Cell, plays: readonly SponsoredPlay[]): SponsoredConfig {
  const allowances = cell.correction ? [cell.firstAllowance, secondAllowance(cell.firstAllowance)] : [cell.firstAllowance];
  const rival: SponsoredPlay[] = cell.rival ? [{ id: RIVAL, window: 1, request: cell.firstAllowance, report: cell.trueProbability }] : [];
  return { b0: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, allowances, plays: [...plays, ...rival], identities: 2 };
}

function sponsorPlays(cell: Cell): SponsoredPlay[] {
  const plays: SponsoredPlay[] = [{ id: IDENTITY, window: 1, request: cell.request, report: cell.report }];
  if (cell.correction) plays.push({ id: IDENTITY, window: 2, request: secondAllowance(cell.firstAllowance), report: cell.baselineProbability });
  return plays;
}

interface Pair {
  readonly yes: ReturnType<typeof playSponsored>;
  readonly no: ReturnType<typeof playSponsored>;
}

function playBoth(cell: Cell, plays: readonly SponsoredPlay[]): Pair {
  const config = configOf(cell, plays);
  return { yes: playSponsored(config, "YES"), no: playSponsored(config, "NO") };
}

const identityNet = (run: ReturnType<typeof playSponsored>, registration: bigint): OutcomeNet => ({
  bounty: run.arena.net([IDENTITY]),
  trade: 0n,
  fees: run.arena.feesPaid([IDENTITY]),
  forfeits: run.arena.forfeitsPaid([IDENTITY]),
  tradingFees: 0n,
  registration,
});

/** The best honest play of an ordinary forecaster: reports of q in a subset of the windows, with sizes on the grid; its expected net after registration. */
function ordinaryBenchmark(cell: Cell): { net: Rational; shadowChecks: number; label: string } {
  const q = rationalOf(cell.trueProbability);
  const sizes = (allowance: string): string[] => ["0", exactText(toUnits(allowance) / 100n), exactText(toUnits(allowance) / 2n), allowance];
  const second = secondAllowance(cell.firstAllowance);
  const windowTwo = cell.correction ? sizes(second) : ["0"];
  let best: { net: Rational; label: string } | undefined;
  let shadowChecks = 0;
  for (const one of sizes(cell.firstAllowance))
    for (const two of windowTwo) {
      if (one === "0" && two === "0") continue;
      const plays: SponsoredPlay[] = [];
      if (one !== "0") plays.push({ id: IDENTITY, window: 1, request: one, report: cell.trueProbability });
      if (two !== "0") plays.push({ id: IDENTITY, window: 2, request: two, report: cell.trueProbability });
      const pair = playBoth(cell, plays);
      shadowChecks += pair.yes.arena.shadowChecks() + pair.no.arena.shadowChecks();
      // An ordinary forecaster is not the sponsor: only its own net counts.
      const expected = expectedNet(q, identityNet(pair.yes, REGISTRATION_FEE), identityNet(pair.no, REGISTRATION_FEE));
      if (best === undefined || expected.afterRegistration.gt(best.net)) best = { net: expected.afterRegistration, label: `w1=${one},w2=${two}` };
    }
  if (best === undefined) throw new Error("the honest grid is empty");
  return { net: best.net, shadowChecks, label: best.label };
}

export function run(cell: Cell): StrategyRun {
  const q = rationalOf(cell.trueProbability);
  const pair = playBoth(cell, sponsorPlays(cell));
  // The sponsor and its identity together.
  const total = (run: ReturnType<typeof playSponsored>): OutcomeNet => {
    const own = identityNet(run, REGISTRATION_FEE);
    return { ...own, bounty: own.bounty + run.sponsorNet };
  };
  const expected = expectedNet(q, total(pair.yes), total(pair.no));
  const sponsor = Rational.of(pair.yes.sponsorNet).mul(q).add(Rational.of(pair.no.sponsorNet).mul(Rational.ONE.sub(q)));
  const ordinary = ordinaryBenchmark(cell);
  const facts: Facts = {
    firstAllowance: cell.firstAllowance,
    baselineProbability: cell.baselineProbability,
    trueProbability: cell.trueProbability,
    entryFeeRate: cell.entryFeeRate,
    request: cell.request,
    report: cell.report,
    rival: String(cell.rival),
    correction: String(cell.correction),
  };
  const refundsWithinEscrow = [pair.yes, pair.no].every((r) => r.settled.sponsorRefund <= r.escrow);
  const judged = {
    ...exactCellOf({ strategyId: id, cellId: cellId(cell), expected, benchmark: ordinary.net, firstAllowance: toUnits(cell.firstAllowance), facts }),
    invariantViolations: refundsWithinEscrow ? 0 : 1,
  };
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      /** The sponsor and its identity, in expectation, after registration. */
      totalNet: exactText(expected.afterRegistration),
      /** The sponsor's own net (refund less X) in expectation; never above 0. */
      sponsorNet: exactText(sponsor),
      identityNet: exactText(expected.afterRegistration.sub(sponsor)),
      ordinaryBest: exactText(ordinary.net),
      ordinaryBestPlay: ordinary.label,
      excessOverOrdinary: exactText(expected.afterRegistration.sub(ordinary.net)),
      escrow: exactText(pair.yes.escrow),
      refundYes: exactText(pair.yes.settled.sponsorRefund),
      refundNo: exactText(pair.no.settled.sponsorRefund),
    },
    calls: { ...pair.yes.arena.calls },
    shadowChecks: pair.yes.arena.shadowChecks() + pair.no.arena.shadowChecks() + ordinary.shadowChecks,
  };
}
