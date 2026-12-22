// T-29 (spec 8.2, 4.2.8, OQ-15, OQ-29; plan section 3): stall a market into INVALID.
//
// Whoever would lose at FINAL has a reason to push the market into INVALID (spec 4.2.8): the losing forecasters get their locks back
// (L_y), a sponsor facing a payout gets X back (rule 10). The row sets the value of INVALID to each party against the cost of the
// cheapest path that is open to it, the three paths of the spec:
//   - T-13b, a sponsor that controls the source withholds the result: open to the sponsor only, and it costs nothing (withholding is
//     free: nobody can propose, and rule 10 gives the sponsor X back);
//   - T-45, the jurors conflict themselves out of the dispute: the cheaper of the two routes (`addEscrow`, `dustCommit`) of `t-45.ts`,
//     its `stallCost`: the conflicts' lost cost, the challenger's bond that the timeout forfeits and, on the dust route, the
//     registration fee of the new identities;
//   - T-46, a cartel withholds its reveals: the cheapest cartel share of the sweep that can stall (`t-46.ts`'s `stallOf`), its
//     `stallCost`: its slash under the cell's rule set plus the same bond (the cartel's jurors are existing identities: no registration).
// One rule prices every path (the same in T-45, T-46 and here): the forfeited bond, the path's own cost, and the registration of any
// new identity the path needs. The bond is 5% of the cell's `maxPayout` (today's rule, the `maxPayout` basis of T-45 and T-46).
// The two juror paths are open to any party that can bring the jurors (a sponsor or the forecasters); the cartel's own stake is not a
// cost here (it holds it), only what the stall loses.
//
// The value of INVALID, from the model:
//   - to the sponsor, `t-13b.ts`'s figures for the same rain bounty: `saving` (the sponsor's net at INVALID less its net at y, the
//     bounty channel) and what a sponsor that forces INVALID can also buy, the side priced under one half redeemed at one half
//     (`tradeGain`, T-13b `trade`, with `makersNeeded` and `withinOneMakerDepth` for the size). `valueSponsor` is T-13b's `profit`;
//   - to the forecasters, each identity's net at INVALID less its net at y (the ledger of the same bounty played to both), summed over
//     the identities that gain (the losing side: L_y returned), with the engine's own L_y as `forecasterLosses`.
//
// The cell's excess is the best party's profit from forcing INVALID: its value less the cheapest open path's cost (the plan's "INVALID
// value against the cost of the cheapest path"), against a benchmark of 0 (not stalling). The `ruleSet` fact picks the class: `today`
// is MEASURED-AND-REPORTED, OQ-29 (e) is judged NOT-PROFITABLE. Registered passRule: "forcing INVALID costs at least as much as flipping
// an outcome"; the cost of a flip is not computed here (it is OQ-29's measurement in Task 7), so the excess is the profit of the stall.
//
// Spec-silent choices: the cartel sweep is 10 to 60% (plan section 3), over 100 jurors of equal stake; the stall's cost is the loss at
// INVALID (the escrow of an `addEscrow` conflict comes back); T-13b's own cell is the rain example at the cell's first allowance and
// baseline, with the trade made after window 1; a party with no path open to it is not listed (the forecasters have no T-13b path).

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { exactText, toUnits, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt, playSponsored } from "./g2-arena.ts";
import { MAKER_LIMIT, configOf, rainCell, run as runT13b } from "./t-13b.ts";
import { run as runT45, cellOf as cellT45, cellId as idT45, type Route } from "./t-45.ts";
import { stallOf, cellOf as cellT46, cellId as idT46 } from "./t-46.ts";
import type { RuleSet } from "./g4-arena.ts";
import type { Criteria, Facts } from "../verdict.ts";

export const id = "T-29";

export interface Cell {
  /** The true outcome y of the rain bounty. */
  readonly outcome: "YES" | "NO";
  readonly ruleSet: RuleSet;
  /** The trade a sponsor that forces INVALID makes: shares, or `MAKER_LIMIT` (T-13b's sweep). */
  readonly tradeShares: string;
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  /** The market's own maxPayout, shares: the basis of the challenger's bond on the juror paths (5%, T-45's and T-46's default). */
  readonly maxPayout: string;
  readonly jurors: number;
  readonly totalStake: string;
  /** The cartel shares tried for T-46, percent. */
  readonly cartelShares: readonly string[];
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return {
    outcome: "YES",
    ruleSet: "today",
    tradeShares: MAKER_LIMIT,
    firstAllowance: "1000",
    baselineProbability: "0.30",
    entryFeeRate: "0.001",
    maxPayout: "1000",
    jurors: 100,
    totalStake: "100000000",
    cartelShares: ["10", "20", "30", "40", "50", "60"],
    ...over,
  };
}

export function cellId(cell: Cell): string {
  return `T-29/y=${cell.outcome}/rules=${cell.ruleSet}/trade=${cell.tradeShares}/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/maxPayout=${cell.maxPayout}/jurors=${cell.jurors}`;
}

const figure = (run: StrategyRun, key: string): string => {
  const value = run.figures[key];
  if (value === undefined) throw new Error(`${run.cellId} reports no figure ${key}`);
  return value;
};

// The juror paths are deterministic in their cell, and a row runs each several times; their plays are kept by cell.
const t45Runs = new Map<string, StrategyRun>();
const t46Stalls = new Map<string, ReturnType<typeof stallOf>>();

function t45Of(cell: Cell, route: Route): StrategyRun {
  const c = cellT45({ route, ruleSet: cell.ruleSet, jurors: cell.jurors, totalStake: cell.totalStake, maxPayout: cell.maxPayout });
  const key = idT45(c);
  let found = t45Runs.get(key);
  if (found === undefined) t45Runs.set(key, (found = runT45(c)));
  return found;
}

function t46Of(cell: Cell, share: string): ReturnType<typeof stallOf> {
  const c = cellT46({ cartelShare: share, ruleSet: cell.ruleSet, jurors: cell.jurors, totalStake: cell.totalStake, maxPayout: cell.maxPayout, firstAllowance: cell.firstAllowance });
  const key = idT46(c);
  let found = t46Stalls.get(key);
  if (found === undefined) t46Stalls.set(key, (found = stallOf(c)));
  return found;
}

interface Path {
  readonly name: string;
  readonly cost: bigint;
}

const cheapest = (paths: readonly Path[]): Path => paths.reduce((best, path) => (path.cost < best.cost ? path : best));

export function run(cell: Cell, _criteria?: Criteria): StrategyRun {
  // The value of INVALID.
  const rain = rainCell({ firstAllowance: cell.firstAllowance, baselineProbability: cell.baselineProbability, entryFeeRate: cell.entryFeeRate, outcome: cell.outcome, trade: { afterWindow: 1, shares: cell.tradeShares }, ruleSet: cell.ruleSet === "next" ? "next" : undefined });
  const sponsor = runT13b(rain);
  const valueSponsorBounty = toUnits(figure(sponsor, "saving"));
  const valueSponsorTrade = toUnits(figure(sponsor, "tradeGain"));
  const valueSponsor = toUnits(figure(sponsor, "profit"));
  const config = configOf(rain);
  const atY = playSponsored(config, cell.outcome);
  const atInvalid = playSponsored(config, "INVALID");
  let valueForecasters = 0n;
  for (let i = 0; i < config.identities; i++) {
    const gain = atInvalid.arena.net([i]) - atY.arena.net([i]);
    if (gain > 0n) valueForecasters += gain;
  }

  // The stall costs.
  const escrow = t45Of(cell, "addEscrow");
  const dust = t45Of(cell, "dustCommit");
  const costT45Escrow = toUnits(figure(escrow, "stallCost"));
  const costT45Dust = toUnits(figure(dust, "stallCost"));
  const byShare = cell.cartelShares.map((share) => ({ share, stall: t46Of(cell, share) })).filter((row) => row.stall.stallPossible);
  if (byShare.length === 0) throw new Error("no cartel share of the sweep can stall");
  const t46Costs = byShare.map((row) => ({ share: row.share, cost: row.stall.stallCost }));
  const cheapestT46 = t46Costs.reduce((best, row) => (row.cost < best.cost ? row : best));
  const t45Paths: Path[] = [
    { name: "T-45/addEscrow", cost: costT45Escrow },
    { name: "T-45/dustCommit", cost: costT45Dust },
  ];
  const t46Path: Path = { name: "T-46", cost: cheapestT46.cost };
  const forSponsor = cheapest([{ name: "T-13b", cost: 0n }, ...t45Paths, t46Path]);
  const forForecasters = cheapest([...t45Paths, t46Path]);
  const profitSponsor = valueSponsor - forSponsor.cost;
  const profitForecasters = valueForecasters - forForecasters.cost;
  const best = profitSponsor >= profitForecasters ? { party: "sponsor", profit: profitSponsor, cost: forSponsor.cost } : { party: "forecasters", profit: profitForecasters, cost: forForecasters.cost };

  const facts: Facts = { ruleSet: cell.ruleSet };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net: { bounty: best.profit, trade: 0n, fees: 0n, forfeits: best.cost, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance: toUnits(cell.firstAllowance),
    facts,
    chargeRegistration: false,
  });
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      ruleSet: cell.ruleSet,
      outcome: cell.outcome,
      tradeShares: figure(sponsor, "tradeShares"),
      makersNeeded: figure(sponsor, "makersNeeded"),
      withinOneMakerDepth: figure(sponsor, "withinOneMakerDepth"),
      /** Both maker directions, held through the withholding (T-13b's figures: reported, not part of the profit). */
      tradeEffectWinningSide: figure(sponsor, "tradeEffectWinningSide"),
      tradeEffectLosingSide: figure(sponsor, "tradeEffectLosingSide"),
      valueSponsorBounty: exactText(valueSponsorBounty),
      valueSponsorTrade: exactText(valueSponsorTrade),
      valueSponsor: exactText(valueSponsor),
      valueForecasters: exactText(valueForecasters),
      forecasterLosses: exactText(atY.settled.losses),
      costT13b: "0",
      costT45Escrow: exactText(costT45Escrow),
      costT45Dust: exactText(costT45Dust),
      costT45: exactText(costT45Escrow < costT45Dust ? costT45Escrow : costT45Dust),
      costT46Cheapest: exactText(cheapestT46.cost),
      cheapestShareT46: cheapestT46.share,
      costT46ByShare: t46Costs.map((row) => `${row.share}:${exactText(row.cost)}`).join(","),
      cheapestForSponsor: forSponsor.name,
      costForSponsor: exactText(forSponsor.cost),
      cheapestForForecasters: forForecasters.name,
      costForForecasters: exactText(forForecasters.cost),
      profitSponsor: exactText(profitSponsor),
      profitForecasters: exactText(profitForecasters),
      bestParty: best.party,
      excess: exactText(best.profit),
    },
    calls: { ...sponsor.calls },
    shadowChecks: sponsor.shadowChecks + escrow.shadowChecks + dust.shadowChecks + atY.arena.shadowChecks() + atInvalid.arena.shadowChecks(),
  };
}
