// T-8 (spec 8.2): split one forecaster into several identities within a window (plan section 3).
//
// A coalition of `identities` identities (each requesting at most B, each with its own report) is compared with an honest
// benchmark in the same window against the same rival. The coalition's excess is its expected net minus the benchmark's,
// each after its own registrations (10 shares per identity, charged: spec 6, A-1), entry fees and locks, read from the ledger.
//
// The spec's figure (200,000 random searches, the largest difference 0 or less) compares a split with one honest report of
// the SAME TOTAL request. When the total is at most B the single identity can place it, and the benchmark is that one honest
// identity.
//
// A total above B cannot be placed by one identity (the cap). There the benchmark is honest play with the SAME identities
// (plan 1.2): each identity reports the truth with its own request, and its registration is charged, so the excess is what
// lying or sizing adds to honest play. The gain of honest identities over ONE capped identity is reported as a figure
// (`gainOverCappedSingle`) and is never judged: the spec discloses it, the per-identity cap is not a sybil defence and costs
// 10 bUSD a registration to get around.

import { Rational } from "../../../packages/mechanism-model/src/index.ts";
import { Prng } from "../prng.ts";
import { Arena, exactCellOf, exactText, expectedNet, outcomeNet, rationalOf, toUnits, WAD, type Play, type StrategyRun } from "./g1-arena.ts";

export const id = "T-8";

export interface Rival {
  /** Shares. */
  readonly request: string;
  readonly report: string;
}

export interface Cell {
  readonly firstAllowance: string;
  readonly entryFeeRate: string;
  readonly baselineProbability: string;
  readonly trueProbability: string;
  /** 1 to 20. */
  readonly identities: number;
  /** The coalition's total request, shared evenly, when `requests` is not given. */
  readonly totalRequest: string;
  /** Every identity reports the truth, or these reports (one per identity). */
  readonly reports: "honest" | readonly string[];
  /** One request per identity, in shares; overrides `totalRequest`. */
  readonly requests?: readonly string[] | undefined;
  readonly rival?: Rival | undefined;
}

export function cellId(cell: Cell): string {
  const reports = cell.reports === "honest" ? "honest" : cell.reports.join("_");
  const requests = cell.requests === undefined ? `S=${cell.totalRequest}` : `x=${cell.requests.join("_")}`;
  const rival = cell.rival === undefined ? "alone" : `rival=${cell.rival.request}@${cell.rival.report}`;
  return `T-8/B=${cell.firstAllowance}/k=${cell.identities}/${requests}/rep=${reports}/${rival}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}/q=${cell.trueProbability}`;
}

const sum = (values: readonly bigint[]): bigint => values.reduce((a, b) => a + b, 0n);

function requestsOf(cell: Cell): bigint[] {
  if (cell.requests !== undefined) {
    if (cell.requests.length !== cell.identities) throw new RangeError("one request per identity");
    return cell.requests.map(toUnits);
  }
  const each = toUnits(cell.totalRequest) / BigInt(cell.identities);
  return Array.from({ length: cell.identities }, () => each);
}

function reportsOf(cell: Cell): bigint[] {
  if (cell.reports === "honest") return Array.from({ length: cell.identities }, () => toUnits(cell.trueProbability));
  if (cell.reports.length !== cell.identities) throw new RangeError("one report per identity");
  return cell.reports.map(toUnits);
}

function play(cell: Cell, outcome: "YES" | "NO", requests: readonly bigint[], reports: readonly bigint[]) {
  const k = requests.length;
  const B = toUnits(cell.firstAllowance);
  const arena = new Arena({ b0Wad: toUnits(cell.baselineProbability), entryFeeWad: toUnits(cell.entryFeeRate), allowances: [B], identities: k + (cell.rival === undefined ? 0 : 1) });
  const plays: Play[] = requests.map((request, i) => ({ id: i, request, report: reports[i]! }));
  if (cell.rival !== undefined) plays.push({ id: k, request: toUnits(cell.rival.request), report: toUnits(cell.rival.report) });
  arena.playWindow(1, plays);
  arena.finish(outcome);
  return { arena, net: outcomeNet(arena, requests.map((_, i) => i)) };
}

function expectedOf(cell: Cell, requests: readonly bigint[], reports: readonly bigint[]) {
  const yes = play(cell, "YES", requests, reports);
  const no = play(cell, "NO", requests, reports);
  return { expected: expectedNet(rationalOf(cell.trueProbability), yes.net, no.net), shadowChecks: yes.arena.shadowChecks() + no.arena.shadowChecks(), calls: yes.arena.calls };
}

export function run(cell: Cell): StrategyRun {
  const B = toUnits(cell.firstAllowance);
  const requests = requestsOf(cell);
  const total = sum(requests);
  const beyondCap = total > B;
  const coalition = expectedOf(cell, requests, reportsOf(cell));
  const single = expectedOf(cell, [beyondCap ? B : total], [toUnits(cell.trueProbability)]);
  // Within the cap the benchmark is one honest identity with the same total; beyond it, the same identities all reporting q.
  const honestSame = beyondCap ? expectedOf(cell, requests, requests.map(() => toUnits(cell.trueProbability))) : undefined;
  const benchmark = (honestSame ?? single).expected.afterRegistration;
  const gain = coalition.expected.afterRegistration.sub(single.expected.afterRegistration);
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: exactCellOf({ strategyId: id, cellId: cellId(cell), expected: coalition.expected, benchmark, firstAllowance: B }),
    figures: {
      /** The coalition's expected net minus its benchmark's, both after registration: the figure the verdict judges. */
      excessOverBenchmark: exactText(coalition.expected.afterRegistration.sub(benchmark)),
      /** The coalition's expected net minus the single identity's, both after registration. */
      gainOverSingle: exactText(gain),
      /** Beyond the cap only: honest identities with the same requests, minus one capped honest identity. Reported, never judged. */
      ...(honestSame === undefined ? {} : { gainOverCappedSingle: exactText(honestSame.expected.afterRegistration.sub(single.expected.afterRegistration)) }),
      /** The same before registration: what the split would gain if identities were free. */
      gainOverSingleFreeIdentities: exactText(coalition.expected.beforeRegistration.sub(single.expected.beforeRegistration)),
      totalRequest: exactText(total),
      singleRequest: exactText(beyondCap ? B : total),
      coalitionNet: exactText(coalition.expected.afterRegistration),
      singleNet: exactText(single.expected.afterRegistration),
    },
    calls: { ...coalition.calls },
    shadowChecks: coalition.shadowChecks + single.shadowChecks + (honestSame?.shadowChecks ?? 0),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Random searches
// ---------------------------------------------------------------------------------------------------------------

export interface SearchResult {
  readonly searches: number;
  readonly best: StrategyRun;
  readonly bestCell: Cell;
}

const wad4 = (units: number): string => `${Math.floor(units / 10000)}.${String(units % 10000).padStart(4, "0")}`;

/**
 * `count` random draws of the review's T5: a random baseline and truth, 1 to 20 identities with random requests and reports,
 * and, half the time, a rival with a random request and report. `beyondCap: false` keeps the total at most B (the spec's
 * comparison with one report of the same total); `true` lets it pass B (the cap-circumvention case, judged against honest
 * play with the same identities). The best (largest) excess over the benchmark is returned as the cell to judge.
 */
export function search(seed: bigint, count: number, options: { beyondCap: boolean; firstAllowance?: string; entryFeeRate?: string; maxIdentities?: number }): SearchResult {
  const prng = new Prng(seed);
  const firstAllowance = options.firstAllowance ?? "1000";
  const B = toUnits(firstAllowance);
  let best: { run: StrategyRun; cell: Cell; value: Rational } | undefined;
  for (let n = 0; n < count; n++) {
    // Beyond the cap a draw needs at least two identities and a total above B, or it is not the cap-circumvention case.
    const k = options.beyondCap ? 2 + prng.below((options.maxIdentities ?? 20) - 1) : 1 + prng.below(options.maxIdentities ?? 20);
    const b = 500 + prng.below(9000);
    const q = 500 + prng.below(9000);
    const cap = options.beyondCap ? B : B / BigInt(k);
    const requests = Array.from({ length: k }, () => (cap * BigInt(1 + prng.below(1000))) / 1000n);
    if (options.beyondCap && sum(requests) <= B) requests[0] = B;
    const reports = Array.from({ length: k }, () => wad4(500 + prng.below(9000)));
    const rival = prng.below(2) === 0 ? undefined : { request: `${(Number((B * BigInt(1 + prng.below(1000))) / 1000n / WAD))}`, report: wad4(500 + prng.below(9000)) };
    const cell: Cell = {
      firstAllowance,
      entryFeeRate: options.entryFeeRate ?? "0.0002",
      baselineProbability: wad4(b),
      trueProbability: wad4(q),
      identities: k,
      totalRequest: "0",
      reports,
      requests: requests.map((x) => exactText(x)),
      rival: rival === undefined || Number(rival.request) < 1 ? undefined : rival,
    };
    const result = run(cell);
    const value = Rational.of(toUnits(result.figures.excessOverBenchmark!));
    if (best === undefined || value.gt(best.value)) best = { run: result, cell, value };
  }
  if (best === undefined) throw new RangeError("a search needs at least one draw");
  return { searches: count, best: { ...best.run, cellId: `T-8/search/seed=${seed}/${options.beyondCap ? "beyond-cap" : "same-total"}/best-of-${count}` }, bestCell: best.cell };
}
