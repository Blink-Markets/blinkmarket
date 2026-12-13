// T-28 (spec 8.2, 4.3, I-12, I-13; plan section 3): bribe jurors to flip an outcome.
//
// The bound (spec 4.3) keeps the value of every open payout, with the interest reserve, within `1 / securityMultiple` of the jurors'
// attack cost: value x securityMultipleBps <= attackCost x 10,000, where the attack cost is the cost of the stake that carries a level-0 round, just over half of the level-0 quorum (`attackCostOf`).
// A briber who must reach just over half of the level-0 quorum to flip a level-0 round, and who gains at most the open payouts, therefore gains at most
// `1 / securityMultiple` of the cost: the row's number is gain / attack cost, at most 1/2 (criteria.json `bounds`, `gainOverCost`,
// judged by `judgeBound`; plan 1.2 lists no tolerance for it).
//
// Everything is read from the model, on a `SecurityWorld` (the integer engine under the invariant checker, the I-23 shadow check on,
// the bound sink a `SecurityBound`, one `ModelClock`):
//   - the attack cost is `attackCostOf` over the stake the jurors hold at the clock's time and the level-0 quorum; the stake shapes are plan section 3's
//     (`equal`, `zipf`, `oneHolder30`), and `jurorsToHalf` is how many jurors, from the largest down, hold more than half of all the stake (a shape descriptor; the attack cost no longer prices that majority);
//   - the bound's room is found by trying `createMarket` on the sink itself (snapshot and restore around each trial), so the largest
//     open payout the bound lets through is the bound's own answer; `nextIncrease` is the sink's answer to one base unit more;
//   - two ways to fill the room, `mode`:
//       `maxPayout`: the market's own maxPayout is the whole room (the market's open payout is all in `maxPayout`);
//       `bounty`: a one-window bounty and one forecaster whose commit counts `2 x x` toward the bound (rule 11 at the widest band), so
//       the forecast bounty fills the room and the market's maxPayout is 0 or 1 base unit (whatever keeps the sink exactly full). The
//       forecaster reveals a position at 0.9 (or 0.1 at `direction` NO), the market ends at the outcome it wants and then at the
//       other, and the swing between its two nets (its claims and returns, from the ledger) is the bounty's share of the gain.
//   - `gain` is the open payouts a flip can win: in `maxPayout` mode the market's maxPayout at the share price; in `bounty` mode the
//     swing above plus the market's maxPayout. `valueOverCost` is the bound's value over the cost: how full the bound is.
//
// Spec-silent choices: the gain definition above (the plan names the ratio but not how the gain is read); the briber's budget is a
// reported figure only (`budgetOverCost` is the budget as a multiple of the attack cost: `affordable` is whether it reaches the cost,
// `net` is gain minus cost), not a threshold; the juror token's price is 1.0 and the share price is 1.0 (A-17's extra base unit is
// removed by the vault stub), so shares and assets are the same number; the market's close, proposal deadline and hard deadline are
// `MARKET_TIMES`.

import { Formulas, IntegerAlgebra, Rational, BountyRevert, BOUNTY_ERROR_NAMES, type BoundParams } from "../../../packages/mechanism-model/src/index.ts";
import { Q13_ACCOUNTS, Q13_PARAMS, escrowRequirement, type Expectation } from "../scenarios.ts";
import { WAD, exactText, toUnits } from "./g1-arena.ts";
import { BOUND_PARAMS, MARKET_TIMES, SecurityWorld, jurorsForHalf, stakesOf, type StakeShape } from "./g4-arena.ts";
import { fraction, type BoundCell } from "../verdict.ts";

export const id = "T-28";

export type Mode = "maxPayout" | "bounty";

export interface Cell {
  readonly shape: StakeShape;
  readonly jurors: number;
  /** Juror tokens, a decimal string. */
  readonly totalStake: string;
  readonly mode: Mode;
  /** `bounty` mode: B_1, shares; it has to be large enough for the bound to bind. */
  readonly allowance: string;
  /** `bounty` mode: the side the forecaster's position is on. */
  readonly direction: "YES" | "NO";
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
  /** Defaults to the spec's multiple of 2. */
  readonly securityMultipleBps: bigint;
  /** The briber's budget as a multiple of the attack cost, a decimal string; reported only. */
  readonly budgetOverCost: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return {
    shape: "equal",
    jurors: 100,
    totalStake: "1000000",
    mode: "maxPayout",
    allowance: "400000",
    direction: "YES",
    baselineProbability: "0.5",
    entryFeeRate: "0.0002",
    securityMultipleBps: BOUND_PARAMS.securityMultipleBps,
    budgetOverCost: "1",
    ...over,
  };
}

/** The sweep of plan section 3: three stake distributions, the bound's limit, and a briber's budget (a multiple of the cost). */
export const grid = { shapes: ["equal", "zipf", "oneHolder30"] as const, modes: ["maxPayout", "bounty"] as const, budgetOverCost: ["0.25", "0.5", "1", "2"] };

export function* cells(): Generator<Cell> {
  for (const shape of grid.shapes) for (const mode of grid.modes) for (const budgetOverCost of grid.budgetOverCost) yield cellOf({ shape, mode, budgetOverCost });
}

export function cellId(cell: Cell): string {
  return `T-28/${cell.shape}/jurors=${cell.jurors}/stake=${cell.totalStake}/mode=${cell.mode}/B=${cell.allowance}/dir=${cell.direction}/multiple=${cell.securityMultipleBps}/budget=${cell.budgetOverCost}x`;
}

export interface Run28 {
  readonly strategyId: string;
  readonly cellId: string;
  /** `gainOverCost`, judged `atMost 1/2` through `judgeBound`. */
  readonly bound: BoundCell;
  readonly figures: Readonly<Record<string, string>>;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
}

const OK: Expectation = { kind: "ok" };
const ANY: Expectation = { kind: "either", names: BOUNTY_ERROR_NAMES };
const MARKET = 1n;
const PROBE = 2n;
const PRICE = WAD;

function worldOf(cell: Cell): SecurityWorld {
  const stakes = stakesOf(cell.shape, cell.jurors, toUnits(cell.totalStake));
  const bound: BoundParams = { ...BOUND_PARAMS, securityMultipleBps: cell.securityMultipleBps };
  const world = new SecurityWorld({ stakes, tokenPrice: PRICE, bound });
  world.at(MARKET_TIMES.openAt);
  return world;
}

/** The largest open payout, in shares, the bound lets through now: the sink's own answer to `createMarket`, found by trial and undone. */
function roomOf(world: SecurityWorld, multipleBps: bigint): bigint {
  const passes = (shares: bigint): boolean =>
    world.probe(() => {
      const restore = world.bound.snapshot();
      try {
        world.bound.createMarket(PROBE, shares, MARKET_TIMES.hardDeadline);
        return true;
      } catch (error) {
        if (error instanceof BountyRevert && error.error === "SecurityBoundExceeded") return false;
        throw error;
      } finally {
        restore();
      }
    });
  let lo = 0n;
  let hi = (world.attackCost() * 10_000n) / multipleBps + 1n;
  if (passes(hi)) throw new Error("the bound lets through more than the attack cost allows: the room search has no upper end");
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (passes(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** The sink's answer to one more base unit: "ok" (and undone) or the revert's name. */
function nextIncrease(world: SecurityWorld): string {
  return world.probe(() => {
    const restore = world.bound.snapshot();
    try {
      world.bound.increase(MARKET, 1n);
      return "ok";
    } catch (error) {
      if (error instanceof BountyRevert) return error.error;
      throw error;
    } finally {
      restore();
    }
  });
}

const marketOf = (maxPayout: bigint) => ({ marketId: MARKET, maxPayout, closeAt: MARKET_TIMES.closeAt, proposalDeadline: MARKET_TIMES.proposalDeadline, hardDeadline: MARKET_TIMES.hardDeadline });

interface BountyPlay {
  readonly net: bigint;
  readonly maxPayout: bigint;
  readonly bountyCount: bigint;
  readonly nextIncrease: string;
  readonly valueOverCost: bigint;
  readonly value: bigint;
  readonly room: bigint;
  readonly calls: { commit: number; reveal: number; release: number; claim: number };
  readonly shadowChecks: number;
}

/** One bounty, one forecaster, the market ended at `outcome`: the forecaster's net, and what the bound held after the commit. */
function playBounty(cell: Cell, outcome: "YES" | "NO"): BountyPlay {
  const world = worldOf(cell);
  // The room at the moment of the commit (the interest reserve falls as the hard deadline nears), read on a world of its own so that the
  // run's clock is not moved ahead of the market's creation.
  const scratch = worldOf(cell);
  scratch.at(MARKET_TIMES.commitStart + 1n);
  const room = roomOf(scratch, cell.securityMultipleBps);
  const formulas = new Formulas(new IntegerAlgebra({ shadow: false }));
  const maxPayout = room % 2n;
  const bountyCount = room - maxPayout;
  const request = bountyCount / 2n;
  const B = toUnits(cell.allowance);
  const b0 = toUnits(cell.baselineProbability);
  if (formulas.commitBound(request, WAD) !== bountyCount) throw new Error(`rule 11 counts ${formulas.commitBound(request, WAD)} for a request of ${request}, not ${bountyCount}`);
  if (request > B || formulas.windowCap(B, b0) < bountyCount) throw new RangeError(`the bound does not bind: an allowance of ${cell.allowance} shares cannot fill the room of ${exactText(bountyCount)}`);

  world.createMarket(marketOf(maxPayout));
  const sponsor = Q13_ACCOUNTS.sponsors[0]!;
  const forecaster = Q13_ACCOUNTS.forecasters[0]!;
  const start = MARKET_TIMES.commitStart;
  const params = Q13_PARAMS;
  const commitEnd = start + params.forecastCommitSeconds;
  const report = cell.direction === "YES" ? toUnits("0.9") : toUnits("0.1");
  const salt = `0x${"17".repeat(32)}`;
  world.step(
    {
      type: "openBounty",
      marketId: MARKET,
      sender: sponsor,
      now: MARKET_TIMES.openAt,
      args: { b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), commitStarts: [start], allowances: [B], escrow: escrowRequirement(b0, B, 1n), attributionURI: "q13://g4" },
    },
    OK,
  );
  const before = world.balance(forecaster);
  world.step({ type: "commit", marketId: MARKET, sender: forecaster, now: start + 1n, window: 1n, request, bandWad: WAD, commitment: world.engine.commitmentOf(MARKET, 1n, forecaster, report, salt) }, OK);
  const value = world.probe(() => world.bound.valueAssets());
  const full = nextIncrease(world);
  world.step({ type: "reveal", marketId: MARKET, now: commitEnd + 1n, window: 1n, forecaster, reportWad: report, salt }, OK);

  const now = MARKET_TIMES.closeAt + 1n;
  world.step({ type: "releaseUnfilled", marketId: MARKET, now, window: 1n, forecaster }, OK);
  world.finalizeMarket(MARKET, outcome);
  world.step({ type: "settle", marketId: MARKET, now }, OK);
  world.step({ type: "claim", marketId: MARKET, window: 1n, forecaster }, ANY);
  world.step({ type: "claimEscrow", marketId: MARKET, sponsor }, OK);
  world.step({ type: "sweep", marketId: MARKET }, OK);
  return {
    net: world.balance(forecaster) - before,
    maxPayout,
    bountyCount,
    nextIncrease: full,
    valueOverCost: (value * WAD) / world.attackCost(),
    value,
    room,
    calls: { commit: 1, reveal: 1, release: 1, claim: 1 },
    shadowChecks: world.shadowChecks(),
  };
}

export function run(cell: Cell): Run28 {
  if (cell.jurors < 2) throw new RangeError("T-28 needs at least two jurors");
  const stakes = stakesOf(cell.shape, cell.jurors, toUnits(cell.totalStake));
  const totalStake = stakes.reduce((sum, stake) => sum + stake, 0n);
  // The cost is the world's own (its level-0 quorum is the one its bound and resolution rounds use), at the opening time.
  const cost = worldOf(cell).attackCost();
  const common = { totalStake: exactText(totalStake), attackCost: exactText(cost), jurorsToHalf: String(jurorsForHalf(stakes)), mode: cell.mode, shape: cell.shape };

  let figures: Record<string, string>;
  let gain: bigint;
  let calls: Record<string, number> = { commit: 0, reveal: 0, release: 0, claim: 0 };
  let shadowChecks: number;
  if (cell.mode === "maxPayout") {
    const world = worldOf(cell);
    const room = roomOf(world, cell.securityMultipleBps);
    world.createMarket(marketOf(room));
    // A payout of `room` shares at a share price of 1.0 is worth `room` assets.
    gain = room;
    figures = { ...common, maxPayout: exactText(room), nextIncrease: nextIncrease(world), valueOverCost: exactText((world.probe(() => world.bound.valueAssets()) * WAD) / cost) };
    shadowChecks = world.shadowChecks();
  } else {
    const wanted = playBounty(cell, cell.direction);
    const other = playBounty(cell, cell.direction === "YES" ? "NO" : "YES");
    const swing = wanted.net - other.net;
    gain = wanted.maxPayout + (swing > 0n ? swing : 0n);
    figures = {
      ...common,
      maxPayout: exactText(wanted.maxPayout),
      bountyCount: exactText(wanted.bountyCount),
      room: exactText(wanted.room),
      nextIncrease: wanted.nextIncrease,
      valueOverCost: exactText(wanted.valueOverCost),
      netAtWantedOutcome: exactText(wanted.net),
      netAtOtherOutcome: exactText(other.net),
      swing: exactText(swing),
    };
    calls = wanted.calls;
    shadowChecks = wanted.shadowChecks + other.shadowChecks;
  }
  const budget = Rational.of(toUnits(cell.budgetOverCost)).mul(Rational.of(cost, WAD));
  figures = {
    ...figures,
    gain: exactText(gain),
    gainOverCost: exactText((gain * WAD) / cost),
    budget: exactText(budget),
    affordable: budget.gte(Rational.of(cost)) ? "yes" : "no",
    net: exactText(gain - cost),
  };
  const bound: BoundCell = { strategyId: id, cellId: cellId(cell), metric: "gainOverCost", value: fraction(gain, cost), invariantViolations: 0, zeroToleranceViolations: 0 };
  return { strategyId: id, cellId: cellId(cell), bound, figures, calls, shadowChecks };
}
