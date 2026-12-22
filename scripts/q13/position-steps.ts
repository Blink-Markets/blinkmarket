// Writes packages/mechanism-model/vectors/position-steps.json: random fills, sales and merges from a fixed seed, then
// one scenario that meets each limit exactly, with the state of the reference model after each. The contract tests replay the file and compare every amount.
//
// Run it after a change to the rules: node --import tsx scripts/q13/position-steps.ts

import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PositionMarket, PositionRevert, WAD, payoutOf, type Merge, type Outcome, type PositionParams, type Side } from "../../packages/mechanism-model/src/index.ts";
import { Prng, scenarioSeed } from "./prng.ts";

export const VECTORS_URL = new URL("../../packages/mechanism-model/vectors/position-steps.json", import.meta.url);

const SEED = 20261222n;
const SCENARIOS = 6;
const STEPS = 40;
const ACCOUNTS = ["0", "1", "2", "3", "4"] as const;
const SIDES: readonly Side[] = ["YES", "NO"];
const OUTCOMES: readonly Outcome[] = ["YES", "NO", "INVALID"];

// The fees and the cap per fill of the Base Sepolia preset. The other two caps are small, so that the steps reach them.
const PARAMS: PositionParams = {
  unit: WAD,
  maxPairs: 16n,
  maxTakerShares: 10n,
  maxFillShares: 5n,
  feeBps: 100n,
  makerFeeShareBps: 2500n,
  minTakerFee: WAD / 1000n,
};

/** Amounts are decimal strings in base units. Accounts are indexes; action, side and outcome are the contract's numbers. */
export interface Step {
  readonly action: 0 | 1;
  readonly maker: number;
  /** The caller: the buyer of an opening fill, or the seller. */
  readonly taker: number;
  readonly side: number;
  readonly quantity: number;
  readonly priceBps: number;
  readonly minCost: string;
  /** The contract's error, or "" when the call passes. After an error the state is what it was. */
  readonly error: string;
  /** pairs, released, deferred, refundOnly; all "0" without a merge. */
  readonly takerMerge: readonly string[];
  readonly makerMerge: readonly string[];
  /** A sale: the part of the seller's cost that did not move. */
  readonly refundOnlyLeft: string;
  readonly escrow: string;
  readonly feePool: string;
  readonly openPairs: string;
  /** yes, no, cost, refundOnly, deferred, makerFree, wallet. The wallet is what came in less what went out. */
  readonly takerAfter: readonly string[];
  readonly makerAfter: readonly string[];
}

export interface Scenario {
  /** Each account's maker deposit before the first step. */
  readonly deposits: readonly string[];
  readonly steps: readonly Step[];
  readonly outcome: number;
  /** What each account redeems at the outcome; "0" also when it has no position. */
  readonly payouts: readonly string[];
}

export interface PositionSteps {
  readonly seed: string;
  readonly params: Readonly<Record<keyof PositionParams, string>>;
  readonly scenarios: readonly Scenario[];
}

const mergeRow = (m: Merge | null): string[] => (m === null ? ["0", "0", "0", "0"] : [m.pairs, m.released, m.deferred, m.refundOnly].map(String));

function stateRow(market: PositionMarket, account: string): string[] {
  const p = market.position(account);
  return [p.yes, p.no, p.cost, p.refundOnly, p.deferred, market.makerFree(account), market.wallet(account)].map(String);
}

interface Call {
  readonly selling: boolean;
  readonly maker: string;
  readonly taker: string;
  readonly side: Side;
  readonly quantity: bigint;
  readonly priceBps: bigint;
  readonly minCost: bigint;
}

function randomCall(market: PositionMarket, rng: Prng): Call {
  const taker = rng.pick(ACCOUNTS);
  const maker = rng.pick(ACCOUNTS.filter((a) => a !== taker));
  const p = market.position(taker);
  const holds = p.yes + p.no;
  const selling = holds > 0n && rng.chance(1, 2);
  // A sale is of the side held, and now and then of one share too many.
  const side: Side = selling ? (p.yes > 0n ? "YES" : "NO") : rng.pick(SIDES);
  const quantity = selling ? rng.between(1n, holds + (rng.chance(1, 8) ? 1n : 0n)) : rng.between(1n, PARAMS.maxFillShares);
  const priceBps = rng.between(1n, 9999n);
  // Half of the sales carry a floor for the cost, around the average cost of the seller's shares.
  const minCost = selling && rng.chance(1, 2) ? (p.cost * quantity * rng.between(20n, 105n)) / (holds * 100n) : 0n;
  return { selling, maker, taker, side, quantity, priceBps, minCost };
}

function run(market: PositionMarket, { selling, maker, taker, side, quantity, priceBps, minCost }: Call): Step {
  const refundOnly = market.position(taker).refundOnly;
  let error = "";
  let takerMerge: Merge | null = null;
  let makerMerge: Merge | null = null;
  try {
    if (selling) ({ makerMerge } = market.sell({ maker, seller: taker, side, quantity, priceBps, minCost }));
    else ({ takerMerge, makerMerge } = market.open({ maker, taker, side, quantity, priceBps }));
  } catch (caught) {
    if (!(caught instanceof PositionRevert)) throw caught;
    error = caught.error;
  }
  return {
    action: selling ? 1 : 0,
    maker: Number(maker),
    taker: Number(taker),
    side: SIDES.indexOf(side),
    quantity: Number(quantity),
    priceBps: Number(priceBps),
    minCost: String(minCost),
    error,
    takerMerge: mergeRow(takerMerge),
    makerMerge: mergeRow(makerMerge),
    refundOnlyLeft: String(selling ? market.position(taker).refundOnly - refundOnly : 0n),
    escrow: String(market.escrow),
    feePool: String(market.feePool),
    openPairs: String(market.openPairs),
    takerAfter: stateRow(market, taker),
    makerAfter: stateRow(market, maker),
  };
}

/** Steps that meet each limit exactly, which random amounts almost never do. */
function limits(): Scenario {
  const market = new PositionMarket(PARAMS);
  // Account 0 can pay for the first fill (2.5 and a fee of 0.0125) and account 3 for one sale at 0.50, with nothing left.
  const deposits = [(WAD * 25125n) / 10_000n, WAD, WAD * 40n, WAD / 2n, WAD * 40n];
  deposits.forEach((amount, i) => market.deposit(ACCOUNTS[i]!, amount));
  const buy = (maker: string, quantity: bigint): Call => ({ selling: false, maker, taker: "1", side: "YES", quantity, priceBps: 5000n, minCost: 0n });
  const sell = (maker: string, quantity: bigint, priceBps: bigint, minCost = 0n): Call => ({ selling: true, maker, taker: "1", side: "YES", quantity, priceBps, minCost });
  const calls = [
    buy("0", 5n), // the maker's whole balance
    sell("2", 1n, 1n), // a price below the fee floor
    sell("2", 1n, 10n), // a price at the fee floor
    sell("2", 1n, 5000n, WAD / 2n + 1n), // one base unit under minCost
    sell("2", 1n, 5000n, WAD / 2n), // exactly minCost
    sell("3", 1n, 5001n), // just more than the maker has
    sell("3", 1n, 5000n), // the maker's whole balance
    sell("2", 1n, 5000n),
    buy("4", 5n),
    buy("4", 5n), // the trader's cap
    buy("4", 1n), // one share above it
    sell("2", 10n, 5000n), // the buyer of a sale passes the trader's cap
    buy("4", 1n), // the market's cap
    buy("4", 1n), // one pair above it
  ];
  const steps = calls.map((call) => run(market, call));
  return { deposits: deposits.map(String), steps, outcome: 2, payouts: payoutsOf(market, "INVALID") };
}

const payoutsOf = (market: PositionMarket, outcome: Outcome) => ACCOUNTS.map((account) => String(payoutOf(market.position(account), outcome, WAD)));

export function positionSteps(): PositionSteps {
  const scenarios = Array.from({ length: SCENARIOS }, (_, index): Scenario => {
    const rng = new Prng(scenarioSeed(SEED, index));
    const market = new PositionMarket(PARAMS);
    const deposits = ACCOUNTS.map((account) => {
      const amount = WAD * rng.between(3n, 15n);
      market.deposit(account, amount);
      return String(amount);
    });
    const steps = Array.from({ length: STEPS }, () => run(market, randomCall(market, rng)));
    const outcome = index % OUTCOMES.length;
    return { deposits, steps, outcome, payouts: payoutsOf(market, OUTCOMES[outcome]!) };
  });
  const params = Object.fromEntries(Object.entries(PARAMS).map(([key, value]) => [key, String(value)])) as PositionSteps["params"];
  return { seed: String(SEED), params, scenarios: [...scenarios, limits()] };
}

/** One line a step, so that a change of the rules shows in a diff as the steps it changes. */
export function serialize(data: PositionSteps): string {
  const scenarios = data.scenarios.map(
    (s) =>
      `    {\n      "deposits": ${JSON.stringify(s.deposits)},\n      "outcome": ${s.outcome},\n      "payouts": ${JSON.stringify(s.payouts)},\n` +
      `      "steps": [\n${s.steps.map((x) => `        ${JSON.stringify(x)}`).join(",\n")}\n      ]\n    }`,
  );
  return `{\n  "seed": ${JSON.stringify(data.seed)},\n  "params": ${JSON.stringify(data.params)},\n  "scenarios": [\n${scenarios.join(",\n")}\n  ]\n}\n`;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(VECTORS_URL, serialize(positionSteps()));
}
