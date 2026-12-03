// T-9 (spec 8.2, 4.9; plan sections 3 and 5): sybil identities copy the baseline to qualify for credit.
//
// A sybil registers an identity (the registration fee, charged here; the refundable role stake is reported beside it), and on
// each of `nMin` funded questions commits the smallest request that can still count (the minimum filled exposure, or one base
// unit when there is none) with a report equal to the baseline. A report that equals the baseline scores exactly 0 (spec 4.9), pays
// no gain and keeps no lock, so its only cost is the entry fee. After `nMin` questions the identity has `nMin` counted entries
// of mean score 0, and the credit test (the read model: one-sided Student's t at alpha) does not find 0 significantly below 0:
// it qualifies. Every entry is identical, so the test has no variance and the mean decides (the read model's recorded choice);
// alpha does not bind for an exact copy, which the curve shows.
//
// What the engine decides. One question is played on the engine with `g` sybil identities in one window (`Arena`, the integer
// engine under the invariant checker, I-23 on): the window closes, the engine's own fill E / R scales each request, and the filled
// exposure of each sybil is x E / R, read from the engine's `WindowClosed` event. A sybil whose filled exposure falls below the
// minimum is dust and does not count, so the window holds only as many sybils as keep their fill above the minimum. That group
// size is found, not typed: the arithmetic guess floor(B / x) is played on the engine and the next size up is played too, and the
// engine must show the guess qualifies and the next one does not (otherwise the row stops). Identities beyond one group use more
// questions (each question hosts one group), so the row reports the questions the ring needs: `ceil(N / group) x nMin`.
//
// The measure (MEASURED-AND-REPORTED): how many identities qualify, and what each cost: the registration fee plus `nMin` entry
// fees (the engine's fee x the commits), with the role stake beside it. The spec's figure, "about 10 bUSD of fees plus a
// refundable 100 each", is reproduced when there is no minimum exposure (the entry fee of a one-base-unit request is one base unit),
// and the curve over the minimum exposure and `nMin` shows what a floor on filled exposure adds.
//
// Spec-silent choices (recorded in the read model where they are its own):
//   - the baseline copied is on the report grid (an exact copy; a baseline off the grid would be copied to the nearest report, whose
//     tiny score would make alpha bind: not run, and refused here);
//   - the question supply is unlimited: the row reports the questions needed rather than limiting by them;
//   - every question has the same allowance and fee, and the sybils are the only forecasters in the window (an honest crowd would
//     scale their fill down, which only shrinks the group);
//   - the filled exposure the credit entry carries is floor(x E / R) base units;
//   - an entry's outcome alternates YES and NO (a flat report scores 0 on both).

import { Rational, creditStanding, type CreditEntry, type CreditStanding } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, REGISTRATION_FEE, bandFor, exactText, ratioText, toUnits, type OutcomeNet } from "./g1-arena.ts";
import { exactCellAt } from "./g2-arena.ts";
import { ROLE_STAKE, type MeasuredRun } from "./g3-arena.ts";
import type { Facts } from "../verdict.ts";

export const id = "T-9";

export interface Cell {
  /** How many sybil identities, 1 to 1,000. */
  readonly identities: number;
  /** The credit test's significance level, a decimal. */
  readonly alpha: string;
  readonly nMin: number;
  /** The minimum filled exposure per entry, shares (a decimal; "0" for none). */
  readonly minFilledShares: string;
  readonly firstAllowance: string;
  readonly baselineProbability: string;
  readonly entryFeeRate: string;
}

export function cellOf(over: Partial<Cell> = {}): Cell {
  return { identities: 10, alpha: "0.05", nMin: 50, minFilledShares: "0", firstAllowance: "1000", baselineProbability: "0.5", entryFeeRate: "0.0002", ...over };
}

/** The sweep of plan sections 3 and 5 (the credit parameters are the grid of criteria.json). */
export const grid = {
  identities: [1, 10, 100, 1000],
  alpha: ["0.01", "0.05", "0.1"],
  nMin: [10, 50, 200, 1600],
  minFilledShares: ["0", "1", "10", "100"],
};

export function* cells(options: { identities?: readonly number[]; alphas?: readonly string[]; nMins?: readonly number[]; minFilled?: readonly string[] } = {}): Generator<Cell> {
  for (const identities of options.identities ?? grid.identities)
    for (const alpha of options.alphas ?? grid.alpha)
      for (const nMin of options.nMins ?? grid.nMin)
        for (const minFilledShares of options.minFilled ?? grid.minFilledShares) yield cellOf({ identities, alpha, nMin, minFilledShares });
}

export function cellId(cell: Cell): string {
  return `T-9/N=${cell.identities}/alpha=${cell.alpha}/nMin=${cell.nMin}/minFilled=${cell.minFilledShares}/B1=${cell.firstAllowance}/b0=${cell.baselineProbability}/phi=${cell.entryFeeRate}`;
}

/** The commit of one sybil: the smallest request that can count. */
export function requestOf(cell: Cell): bigint {
  const minimum = toUnits(cell.minFilledShares);
  return minimum > 0n ? minimum : 1n;
}

export interface GroupFact {
  readonly sybils: number;
  readonly request: bigint;
  /** What each sybil paid in entry fee on this question, and its net from the bounty (minus the fee). */
  readonly fee: bigint;
  readonly net: bigint;
  /** The engine's fill: the revealed total R and the filled total E of the window. */
  readonly revealed: bigint;
  readonly filledTotal: bigint;
  /** floor(x E / R), base units. */
  readonly filled: bigint;
  readonly baseline: bigint;
  /** The effective report of a sybil (the baseline). */
  readonly report: bigint;
  readonly calls: Readonly<Record<string, number>>;
  readonly shadowChecks: number;
}

const memo = new Map<string, GroupFact>();

/** One question with `sybils` copies of the baseline in its window, played on the engine (cached by what it depends on). */
export function groupFact(cell: Cell, sybils: number): GroupFact {
  const key = JSON.stringify([cell.firstAllowance, cell.baselineProbability, cell.entryFeeRate, String(requestOf(cell)), sybils]);
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const b0 = toUnits(cell.baselineProbability);
  if (b0 % 10n ** 14n !== 0n) throw new RangeError("T-9 copies a baseline that is on the report grid");
  const request = requestOf(cell);
  const arena = new Arena({ b0Wad: b0, entryFeeWad: toUnits(cell.entryFeeRate), allowances: [toUnits(cell.firstAllowance)], identities: sybils });
  const baseline = arena.baselineBefore(1);
  arena.playWindow(1, Array.from({ length: sybils }, (_, i) => ({ id: i, request, report: baseline, band: bandFor(baseline, baseline) })));
  arena.finish("YES");
  const closed = arena.events.filter((event): event is Extract<(typeof arena.events)[number], { name: "WindowClosed" }> => event.name === "WindowClosed");
  if (closed.length !== 1) throw new Error(`expected one WindowClosed event, found ${closed.length}`);
  const { revealed, filled: filledTotal } = closed[0]!;
  const commit = arena.view().commits.get(`1:${arena.account(0)}`);
  if (commit === undefined || commit.report === undefined) throw new Error("the sybil's commit is not in the engine's view");
  const fact: GroupFact = {
    sybils,
    request,
    fee: commit.fee,
    net: arena.net([0]),
    revealed,
    filledTotal,
    filled: (request * filledTotal) / revealed,
    baseline,
    report: commit.report,
    calls: { ...arena.calls },
    shadowChecks: arena.shadowChecks(),
  };
  memo.set(key, fact);
  return fact;
}

export interface Ring {
  /** Sybils one question can host with every fill still counting. */
  readonly group: number;
  readonly groupFact: GroupFact;
  /** The engine's fill with one more sybil in the window (undefined when the ring never reaches it). */
  readonly crowdedFact: GroupFact | undefined;
}

/** The group size found on the engine: the arithmetic guess qualifies, and (when the ring is larger) the next size up does not. */
export function ringOf(cell: Cell): Ring {
  if (!Number.isInteger(cell.identities) || cell.identities < 1) throw new RangeError("a ring has at least one identity");
  const request = requestOf(cell);
  const allowance = toUnits(cell.firstAllowance);
  const minimum = toUnits(cell.minFilledShares);
  if (request > allowance) throw new RangeError("the minimum filled exposure is above the allowance: no sybil can have it filled");
  const guess = allowance / request;
  const group = guess > BigInt(cell.identities) ? cell.identities : Number(guess);
  const fact = groupFact(cell, group);
  if (fact.filled < minimum) throw new Error(`the engine fills a group of ${group} below the minimum (${fact.filled} < ${minimum}): the capacity guess is wrong`);
  if (group >= cell.identities) return { group, groupFact: fact, crowdedFact: undefined };
  const crowded = groupFact(cell, group + 1);
  if (crowded.filled >= minimum) throw new Error(`the engine still fills ${group + 1} sybils above the minimum: the capacity guess is wrong`);
  return { group, groupFact: fact, crowdedFact: crowded };
}

/** One sybil's `nMin` entries, built from the engine's own numbers, and the read model's standing. */
export function standingOf(cell: Cell, fact: GroupFact): CreditStanding {
  const entries: CreditEntry[] = [];
  for (let q = 0; q < cell.nMin; q++)
    entries.push({ question: BigInt(q), forecaster: "sybil", bucket: "short", revealedAt: BigInt(q), baselineWad: fact.baseline, reportWad: fact.report, outcome: q % 2 === 0 ? "YES" : "NO", filled: fact.filled });
  return creditStanding(entries, { alpha: Number(cell.alpha), nMin: cell.nMin, minFilled: toUnits(cell.minFilledShares) });
}

/** What one qualified identity cost: the registration fee and its `nMin` entry fees, base units. */
export function costPerIdentity(cell: Cell, fact: GroupFact): bigint {
  return REGISTRATION_FEE + BigInt(cell.nMin) * fact.fee;
}

export function run(cell: Cell): MeasuredRun & { readonly ring: Ring; readonly standing: CreditStanding } {
  const ring = ringOf(cell);
  const fact = ring.groupFact;
  const standing = standingOf(cell, fact);
  const qualified = standing.qualified ? cell.identities : 0;
  const groups = Math.ceil(cell.identities / ring.group);
  const nMin = BigInt(cell.nMin);
  const n = BigInt(cell.identities);
  const perIdentity = costPerIdentity(cell, fact);
  // The ring's accounting: every identity on every one of its nMin questions pays what the engine charged one of them.
  const net: OutcomeNet = { bounty: n * nMin * fact.net, trade: 0n, fees: n * nMin * fact.fee, forfeits: 0n, tradingFees: 0n, registration: n * REGISTRATION_FEE };
  const facts: Facts = {
    identities: String(cell.identities),
    alpha: cell.alpha,
    nMin: String(cell.nMin),
    minFilledShares: cell.minFilledShares,
    firstAllowance: cell.firstAllowance,
    baselineProbability: cell.baselineProbability,
    entryFeeRate: cell.entryFeeRate,
  };
  // The fill bounds (I-6) are the invariant checker's: it throws on a breach, so a returned cell had no violation.
  const judged = exactCellAt({ strategyId: id, cellId: cellId(cell), net, benchmark: Rational.ZERO, firstAllowance: toUnits(cell.firstAllowance), facts });
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: judged,
    figures: {
      qualified: String(qualified),
      costPerIdentity: exactText(perIdentity),
      /** The entry fees alone, the part that grows with nMin and the minimum exposure. */
      entryFeesPerIdentity: exactText(nMin * fact.fee),
      registration: exactText(REGISTRATION_FEE),
      /** Refundable unless slashed; not charged. */
      roleStakePerIdentity: exactText(ROLE_STAKE),
      totalCost: exactText(n * perIdentity),
      totalRoleStake: exactText(n * ROLE_STAKE),
      groupSize: String(ring.group),
      groups: String(groups),
      questionsNeeded: String(BigInt(groups) * nMin),
      entryFee: exactText(fact.fee),
      filledEach: exactText(fact.filled),
      request: exactText(fact.request),
      scoreMean: String(standing.mean),
      standingN: String(standing.n),
      pLower: standing.pLower === undefined ? "n/a" : ratioText(Rational.of(BigInt(Math.round(standing.pLower * 1e9)), 10n ** 9n), 6),
    },
    calls: { ...fact.calls },
    shadowChecks: fact.shadowChecks + (ring.crowdedFact?.shadowChecks ?? 0),
    ring,
    standing,
  };
}
