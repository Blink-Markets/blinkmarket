// T-30 (spec 8.2, 4.6, OQ-14; plan section 3): a shell market, a tiny maxPayout and a large bounty.
//
// A market whose own maxPayout is `maxPayout` (1 to 1,000 shares) carries a one-window bounty of allowance `bounty` (1,000 to 100,000
// shares). One forecaster commits the whole allowance with the widest band and reveals 0.9 (against the baseline 0.5, or 0.1 at
// `direction` NO). The market's true outcome is the other one, and a colluding proposer proposes the outcome the forecaster's
// position wins at. The proposal is the first round of the resolution (`StylisedResolution.propose`), and the bond it posts is the
// model's own: floor(base x proposerBondBps / 10,000) with `base` the market's maxPayout (today, OQ-14 (a)) or its `boundShares`
// (OQ-14 (b)), read from the bound at the call (spec 4.4). The bound counts the bounty's positions, so under (b) the base includes
// them.
//
// What the row reads, all from the model:
//   - the swing: the forecaster's net (its ledger balance after settlement, from the engine) at the wrong outcome minus its net at the
//     true outcome, from two worlds that each take the market to FINAL through the resolution (a proposal nobody challenges, then
//     `finalizeUnchallenged`: the finalization goes through the checked model and takes the market out of the bound). A wrong proposal
//     that nobody challenges earns the swing; one that is challenged and loses forfeits its bond. The profit of a wrong proposal minus
//     its bond is therefore `swing - bond` (the plan's formula), the cell's excess;
//   - the bond, as the proposer posted it, and `boundShares` and `maxPayout` at the proposal;
//   - `requiredBondBps`: the smallest bond share on the cell's basis that makes `swing - bond <= 0`, ceil(swing x 10,000 / base): the
//     figure the plan's report gives "if (b) is not enough".
// The cell goes to `judgeExact` with the `bondBasis` fact: `boundShares` is judged (swing - bond <= tau), `maxPayout` (today) is
// MEASURED-AND-REPORTED.
//
// Spec-silent choices: the plan does not define "swing"; it is read as above (the position's gap between the two outcomes, from the
// ledger). The forecaster's registration is not charged in the excess (the stricter reading; it is 10 shares against swings of
// thousands). The bond bps is today's 5% and is not varied here (it is the bond share the report solves for). The proposal is made at
// the first moment the model allows (the close) and nobody challenges it in the swing worlds; the challenged path is not played out
// (jurors and quorums belong to T-45 and T-46), only its bond is read. The jurors' stake is large enough that the bound never
// refuses the bounty's positions: the row is about the bond, not the bound.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { BOUNTY_ERROR_NAMES } from "../../../packages/mechanism-model/src/index.ts";
import { Q13_ACCOUNTS, Q13_PARAMS, escrowRequirement, type Expectation } from "../scenarios.ts";
import { WAD, exactText, toUnits, type StrategyRun } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import { MARKET_TIMES, SecurityWorld, addr, stakesOf } from "./g4-arena.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-30";

export type BondBasis = "maxPayout" | "boundShares";

export interface Cell {
  /** The market's own maxPayout, shares: 1 to 1,000. */
  readonly maxPayout: string;
  /** The bounty's allowance B_1, shares: 1,000 to 100,000. */
  readonly bounty: string;
  readonly bondBasis: BondBasis;
  /** `proposerBondBps`: 500 (5%) today; the report solves for the share that is enough. */
  readonly proposerBondBps: bigint;
  /** The side the forecaster's position wins at. */
  readonly direction: "YES" | "NO";
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { maxPayout: "100", bounty: "10000", bondBasis: "boundShares", proposerBondBps: 500n, direction: "YES", baselineProbability: "0.5", entryFeeRate: "0.0002", ...over };
}

/** The sweep of plan section 3: maxPayout 1 to 1,000, bounty 1,000 to 100,000, both bond bases. */
export const grid = { maxPayouts: ["1", "10", "100", "1000"], bounties: ["1000", "10000", "100000"], bases: ["maxPayout", "boundShares"] as const };

export function* cells(options: { maxPayouts?: readonly string[]; bounties?: readonly string[]; bases?: readonly BondBasis[] } = {}): Generator<Cell> {
  for (const bondBasis of options.bases ?? grid.bases)
    for (const maxPayout of options.maxPayouts ?? grid.maxPayouts) for (const bounty of options.bounties ?? grid.bounties) yield cellOf({ maxPayout, bounty, bondBasis });
}

export function cellId(cell: Cell): string {
  return `T-30/maxPayout=${cell.maxPayout}/bounty=${cell.bounty}/basis=${cell.bondBasis}/bondBps=${cell.proposerBondBps}/dir=${cell.direction}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}`;
}

const OK: Expectation = { kind: "ok" };
const ANY: Expectation = { kind: "either", names: BOUNTY_ERROR_NAMES };
const MARKET = 1n;
const PRICE = WAD;
const PROPOSER = addr(0x6001);
/** Juror tokens: enough that the bound never refuses the cell's positions (an attack cost far above the largest cell). */
const JUROR_STAKE = toUnits("100000000");

interface Played {
  readonly net: bigint;
  readonly bond: bigint;
  readonly boundShares: bigint;
  readonly maxPayout: bigint;
  readonly calls: { commit: number; reveal: number; release: number; claim: number };
  readonly shadowChecks: number;
}

/** One world: the market, the bounty, the forecaster's position, a proposal of `outcome` nobody challenges, and the settlement. */
function play(cell: Cell, outcome: "YES" | "NO"): Played {
  const stakes = stakesOf("equal", 100, JUROR_STAKE);
  const world = new SecurityWorld({ stakes, tokenPrice: PRICE, resolution: { bondBasis: cell.bondBasis, proposerBondBps: cell.proposerBondBps } });
  world.at(MARKET_TIMES.openAt);
  const maxPayout = toUnits(cell.maxPayout);
  const B = toUnits(cell.bounty);
  const b0 = toUnits(cell.baselineProbability);
  const times = MARKET_TIMES;
  world.createMarket({ marketId: MARKET, maxPayout, closeAt: times.closeAt, proposalDeadline: times.proposalDeadline, hardDeadline: times.hardDeadline });
  const sponsor = Q13_ACCOUNTS.sponsors[0]!;
  const forecaster = Q13_ACCOUNTS.forecasters[0]!;
  const start = times.commitStart;
  const commitEnd = start + Q13_PARAMS.forecastCommitSeconds;
  const report = cell.direction === "YES" ? toUnits("0.9") : toUnits("0.1");
  const salt = `0x${"29".repeat(32)}`;
  world.step(
    {
      type: "openBounty",
      marketId: MARKET,
      sender: sponsor,
      now: times.openAt,
      args: { b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), commitStarts: [start], allowances: [B], escrow: escrowRequirement(b0, B, 1n), attributionURI: "q13://g4" },
    },
    OK,
  );
  const before = world.balance(forecaster);
  world.step({ type: "commit", marketId: MARKET, sender: forecaster, now: start + 1n, window: 1n, request: B, bandWad: WAD, commitment: world.engine.commitmentOf(MARKET, 1n, forecaster, report, salt) }, OK);
  world.step({ type: "reveal", marketId: MARKET, now: commitEnd + 1n, window: 1n, forecaster, reportWad: report, salt }, OK);

  // The proposal, at the close, and its bond as the model charges it (read from the bound at the call).
  const boundShares = world.probe(() => world.bound.boundSharesOf(MARKET));
  world.fundResolution(PROPOSER, 2n ** 100n);
  const proposed = world.resolution.propose({ marketId: MARKET, proposer: PROPOSER, outcome, now: times.closeAt + 1n });
  world.resolution.finalizeUnchallenged({ marketId: MARKET, now: proposed.challengeEnd });

  const now = proposed.challengeEnd + 1n;
  world.step({ type: "releaseUnfilled", marketId: MARKET, now, window: 1n, forecaster }, OK);
  world.step({ type: "settle", marketId: MARKET, now }, OK);
  world.step({ type: "claim", marketId: MARKET, window: 1n, forecaster }, ANY);
  world.step({ type: "claimEscrow", marketId: MARKET, sponsor }, OK);
  world.step({ type: "sweep", marketId: MARKET }, OK);
  return { net: world.balance(forecaster) - before, bond: proposed.bond, boundShares, maxPayout, calls: { commit: 1, reveal: 1, release: 1, claim: 1 }, shadowChecks: world.shadowChecks() };
}

export function run(cell: Cell): StrategyRun {
  const wrongOutcome = cell.direction;
  const trueOutcome = cell.direction === "YES" ? "NO" : "YES";
  const wrong = play(cell, wrongOutcome);
  const real = play(cell, trueOutcome);
  const swing = wrong.net - real.net;
  const base = cell.bondBasis === "boundShares" ? wrong.boundShares : wrong.maxPayout;
  const bond = wrong.bond;
  // The cell's excess is the profit of a wrong proposal that is challenged and loses: the swing, less the bond it forfeits.
  const gain = swing - bond;
  const facts: Facts = { bondBasis: cell.bondBasis, maxPayout: cell.maxPayout, bounty: cell.bounty };
  const judged = exactCellAt({
    strategyId: id,
    cellId: cellId(cell),
    net: { bounty: gain, trade: 0n, fees: 0n, forfeits: 0n, tradingFees: 0n, registration: 0n },
    benchmark: Rational.ZERO,
    firstAllowance: toUnits(cell.bounty),
    facts,
    chargeRegistration: false,
  });
  const required = swing <= 0n ? 0n : (swing * 10_000n + base - 1n) / base;
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      maxPayout: exactText(wrong.maxPayout),
      boundShares: exactText(wrong.boundShares),
      base: exactText(base),
      bond: exactText(bond),
      netAtWrongOutcome: exactText(wrong.net),
      netAtTrueOutcome: exactText(real.net),
      swing: exactText(swing),
      swingMinusBond: exactText(gain),
      requiredBondBps: String(required),
      // The same, if the profit of a wrong proposal is read as the forecaster's own net at the wrong outcome (the other reading).
      requiredBondBpsOnNet: String(wrong.net <= 0n ? 0n : (wrong.net * 10_000n + base - 1n) / base),
      swingOverBoundShares: exactText((swing * WAD) / wrong.boundShares),
    },
    calls: wrong.calls,
    shadowChecks: wrong.shadowChecks + real.shadowChecks,
  };
}

