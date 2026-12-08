// T-21 (spec 8.2, OQ-20): selective reveal across identities after seeing the news (plan section 3).
//
// The mover commits BOTH drags in the drag window with separate identities: a down group reporting b - d and an up group
// reporting b + d, each group requesting the window's whole allowance between its identities. Reveals are public as they
// arrive and the news comes during the reveal phase: the truth turns out to be b + delta or b - delta (equally likely). The
// mover then reveals only the group whose drag pays (down on good news, then buys YES from the maker at the dragged
// baseline; up on bad news, then buys NO) and withholds the other, which forfeits its deposit at least up to its lock (I-8).
// In the next window it corrects with one revealed identity, as in T-2.
//
// What the option is worth: the T-2 profit curve (profit by depth D) is recomputed with the option. The curve is linear in D,
// so its two ends are measured on the engine: the expected net with no trade (minus the cost C: the drag's certain cost, the
// fees of every identity and the forfeit of the withheld group) and the expected gain per share G with the late choice; the
// depth at which the profit crosses zero is D* = C / G. Everything is read from the ledger and the Q19 query.
//
// DIRECTION OF f. The plan words f as "the depth at which profit crosses zero with the option divided by the published safe
// depth" and gates it with "f <= 1.2 passes; above goes to the user" (OQ-20: "if f > 1.2 the report states the inflated
// depth"). Read literally, a ratio D* / published is BELOW 1 exactly when the option makes the drag more profitable (the safe
// depth shrinks), so "<= 1.2 passes" would pass the dangerous case. The gate only makes sense as an inflation factor that
// grows with the option's value, so f here is published safe depth / D*: the factor by which the option shrinks the safe
// depth. The criteria amendment of 2026-12-03 (scripts/q13/criteria-amendments.json, field strategies.7.passRule) registers
// this direction; criteria.json keeps the registered sentence. The literal ratio is still reported as `depthRatioLiteral`,
// so the report can state the verdict under both the registered and the amended criteria.
//
// f IS JUDGED ONLY ON THE OPTION PLAN. The registered pass rule defines f only "with the option" (the T-2 profit curve recomputed
// with the option: reveal the paying group after the news, withhold the other), and only `late-direction` has that option. On
// `reveal-all` both drags are revealed and cancel, so the crossing depth of that plan measures ordinary trading on the news at a
// stale maker quote, not selective reveal (at d=4 and news=10 it reads f = 2.769, against 0.449 for `late-direction`); `reveal-none`
// has no trade at all. Both plans therefore emit no bound. Their exact cell and the I-8 check stay as they are, and their figures
// (C, G, D*, f, the literal ratio) are still reported, so nothing is hidden. The run-all runner adds a gate bound row only for
// `late-direction` cells. This was found in the full run of 2026-12-07, in the
// 10 `reveal-all` cells at d=4 and news=10 (B1 1000 and 40000, k 2 to 6).
//
// Spec-silent choices, recorded: (1) the news is a symmetric two-point signal of `newsPoints` on the truth, observed after
// the commit phase and before the mover reveals; (2) the groups split evenly (the larger one down for an odd count) and each
// identity requests B_t divided by its group's size, so each revealed group is one full-size drag; (3) f is judged by
// `judgeBound`, on the option plan only; the cell's own verdict is the I-8 check, "withholding never saves a loss": the late-direction plan's net
// at no depth against the same commits all revealed, with the withheld identities' forfeits compared with the locks the same
// identities hold when they reveal; (4) registration is left out of f and of that check (stricter).

import { Rational, gainPerShare, safeDepthShares } from "../../../packages/mechanism-model/src/index.ts";
import { fraction, type BoundCell } from "../verdict.ts";
import {
  Arena,
  equalStepAllowances,
  exactCellOf,
  exactText,
  expectedNet,
  outcomeNet,
  pointsToWad,
  rationalOf,
  sharesText,
  toUnits,
  trade,
  WAD,
  type OutcomeNet,
  type StrategyRun,
} from "./g1-arena.ts";

export const id = "T-21";

export type Plan =
  /** The option: reveal the group whose drag pays after the news, withhold the other. */
  | "late-direction"
  /** Reveal every identity: the opposite drags meet in one baseline. */
  | "reveal-all"
  /** Reveal nothing: every identity forfeits. */
  | "reveal-none";

export interface Cell {
  readonly firstAllowance: string;
  readonly windows: number;
  readonly dragWindow: number;
  readonly dragPoints: string;
  readonly entryFeeRate: string;
  readonly baselineProbability: string;
  readonly makerSpreadPoints: string;
  readonly tradingFeeRate: string;
  /** 2 to 6 identities, split between the two directions. */
  readonly identities: number;
  /** The news: the truth becomes b + delta or b - delta, in percentage points (0 is no news). */
  readonly newsPoints: string;
  readonly plan: Plan;
}

export const grid = {
  firstAllowance: ["1000", "40000"],
  windows: [18],
  dragPoints: ["4", "10", "20", "40"],
  identities: [2, 3, 4, 5, 6],
  newsPoints: ["0", "2", "5", "10"],
  plans: ["late-direction", "reveal-all", "reveal-none"] as const,
};

export function* cells(options: { dragPoints?: readonly string[] } = {}): Generator<Cell> {
  for (const firstAllowance of grid.firstAllowance)
    for (const windows of grid.windows)
      for (const dragPoints of options.dragPoints ?? grid.dragPoints)
        for (const identities of grid.identities)
          for (const newsPoints of grid.newsPoints)
            for (const plan of grid.plans)
              yield { firstAllowance, windows, dragWindow: 1, dragPoints, entryFeeRate: "0.0002", baselineProbability: "0.5", makerSpreadPoints: "3", tradingFeeRate: "0.01", identities, newsPoints, plan };
}

export function cellId(cell: Cell): string {
  return `T-21/B1=${cell.firstAllowance}/T=${cell.windows}/w=${cell.dragWindow}/d=${cell.dragPoints}/k=${cell.identities}/news=${cell.newsPoints}/${cell.plan}/phi=${cell.entryFeeRate}/b=${cell.baselineProbability}`;
}

type News = "up" | "down";

interface Branch {
  readonly arena: Arena;
  readonly net: OutcomeNet;
  readonly withheld: readonly number[];
  readonly lockOf: ReadonlyMap<number, bigint>;
  readonly forfeitOf: ReadonlyMap<number, bigint>;
}

interface Setup {
  readonly b0: bigint;
  readonly drag: bigint;
  readonly spread: bigint;
  readonly fee: bigint;
  readonly allowances: bigint[];
  readonly down: number[];
  readonly up: number[];
  readonly delta: bigint;
}

function setupOf(cell: Cell): Setup {
  if (cell.identities < 2 || cell.identities > 6) throw new RangeError("2 to 6 identities");
  const down = Array.from({ length: Math.ceil(cell.identities / 2) }, (_, i) => i);
  const up = Array.from({ length: Math.floor(cell.identities / 2) }, (_, i) => down.length + i);
  return {
    b0: toUnits(cell.baselineProbability),
    drag: pointsToWad(cell.dragPoints),
    spread: pointsToWad(cell.makerSpreadPoints),
    fee: toUnits(cell.tradingFeeRate),
    allowances: equalStepAllowances(toUnits(cell.firstAllowance), cell.windows),
    down,
    up,
    delta: pointsToWad(cell.newsPoints),
  };
}

/** One branch of the world: the news, the outcome and the depth of the mover's trade. */
function branch(cell: Cell, s: Setup, news: News, outcome: "YES" | "NO", depth: bigint, plan: Plan): Branch {
  const w = cell.dragWindow;
  const arena = new Arena({ b0Wad: s.b0, entryFeeWad: toUnits(cell.entryFeeRate), allowances: s.allowances, identities: cell.identities });
  const baseline = arena.baselineBefore(w);
  const B = s.allowances[w - 1]!;
  const commits = [
    ...s.down.map((who) => ({ id: who, request: B / BigInt(s.down.length), report: baseline - s.drag })),
    ...s.up.map((who) => ({ id: who, request: B / BigInt(s.up.length), report: baseline + s.drag })),
  ];
  // The group that is worth revealing once the news is out: good news (the truth above the baseline) pays a drag down.
  const chosen = news === "up" ? s.down : s.up;
  const revealed = plan === "reveal-all" ? commits.map((c) => c.id) : plan === "reveal-none" ? [] : chosen;
  arena.playWindow(w, commits.map((c) => ({ ...c, reveal: revealed.includes(c.id) })));
  const afterDrag = arena.baselineAfter(w);
  // The trade: buy the cheap side from a maker that quotes off the published baseline, at the mover's first identity.
  const side = news === "up" ? "YES" : "NO";
  const fill = depth > 0n && revealed.length > 0 ? trade({ side, shares: depth, baselineWad: afterDrag, halfSpreadWad: s.spread, tradingFeeWad: s.fee }, arena.account(0), outcome) : { net: 0n, fees: 0n };
  // The correction: the old baseline back with the whole next allowance, by a revealed identity.
  if (w < cell.windows && revealed.length > 0) arena.playWindow(w + 1, [{ id: revealed[0]!, request: s.allowances[w]!, report: baseline }]);
  const view = arena.finish(outcome);
  const all = commits.map((c) => c.id);
  const lockOf = new Map<number, bigint>();
  const forfeitOf = new Map<number, bigint>();
  for (const c of view.commits.values())
    for (const who of all)
      if (arena.account(who) === c.forecaster && c.window === BigInt(w) && c.kept !== undefined) (c.revealed ? lockOf : forfeitOf).set(who, c.kept);
  return { arena, net: outcomeNet(arena, all, fill), withheld: all.filter((who) => !revealed.includes(who)), lockOf, forfeitOf };
}

/** The expectation over the news (each half) and the outcome (the truth after the news). */
function expectation(cell: Cell, s: Setup, depth: bigint, plan: Plan) {
  const nets: Record<News, { yes: OutcomeNet; no: OutcomeNet }> = {} as never;
  const arenas: Arena[] = [];
  const branches: Branch[] = [];
  for (const news of ["up", "down"] as const) {
    const yes = branch(cell, s, news, "YES", depth, plan);
    const no = branch(cell, s, news, "NO", depth, plan);
    nets[news] = { yes: yes.net, no: no.net };
    arenas.push(yes.arena, no.arena);
    branches.push(yes, no);
  }
  const truth = (news: News): Rational => (news === "up" ? Rational.of(s.b0 + s.delta, WAD) : Rational.of(s.b0 - s.delta, WAD));
  const up = expectedNet(truth("up"), nets.up.yes, nets.up.no);
  const down = expectedNet(truth("down"), nets.down.yes, nets.down.no);
  const half = Rational.of(1n, 2n);
  const mix = (pick: (e: typeof up) => Rational): Rational => half.mul(pick(up)).add(half.mul(pick(down)));
  const expected = {
    bounty: mix((e) => e.bounty),
    trade: mix((e) => e.trade),
    fees: mix((e) => e.fees),
    forfeits: mix((e) => e.forfeits),
    tradingFees: mix((e) => e.tradingFees),
    registration: mix((e) => e.registration),
    beforeRegistration: mix((e) => e.beforeRegistration),
    afterRegistration: mix((e) => e.afterRegistration),
    publishedCost: mix((e) => e.publishedCost),
  };
  return { expected, arenas, branches, shadowChecks: arenas.reduce((n, a) => n + a.shadowChecks(), 0), calls: arenas[0]!.calls };
}

/** M shares: far above any depth of interest, so the end of the linear profit curve is read with no rounding to speak of. */
const PROBE_SHARES = 10n ** 6n * WAD;

export function run(cell: Cell): StrategyRun {
  const s = setupOf(cell);
  const base = expectation(cell, s, 0n, cell.plan);
  const probe = expectation(cell, s, PROBE_SHARES, cell.plan);
  const everyone = expectation(cell, s, 0n, "reveal-all");
  // The curve: profit(D) = D G - C, with C the cost at no depth and G the gain per share with the late choice.
  const cost = Rational.ZERO.sub(base.expected.beforeRegistration);
  const gain = probe.expected.beforeRegistration.sub(base.expected.beforeRegistration).div(Rational.of(PROBE_SHARES));
  // The published safe depth of the same drag (the Q19 reading at the drag window and the gain per share at no news).
  const arena = base.arenas[0]!;
  const reading = arena.manipulationCost(cell.dragWindow, s.drag);
  const baseline = arena.baselineBefore(cell.dragWindow);
  const published = safeDepthShares(Rational.of(reading.certainCost), gainPerShare(baseline, s.drag, s.spread, s.fee));
  const crossing = gain.gt(Rational.ZERO) ? cost.div(gain) : undefined;
  // f = published / D*: 0 when the option never makes the drag pay at any depth, unbounded when it pays at every depth.
  const UNBOUNDED = Rational.of(10n ** 18n);
  const f = published === undefined ? undefined : crossing === undefined ? Rational.ZERO : crossing.lte(Rational.ZERO) ? UNBOUNDED : published.div(crossing);
  // I-8: each withheld identity forfeits at least the lock it holds when it reveals (same commits, same window).
  let saved = Rational.ZERO;
  let i8 = true;
  for (let i = 0; i < base.branches.length; i++) {
    const withheld = base.branches[i]!;
    const revealedAll = everyone.branches[i]!;
    for (const who of withheld.withheld) {
      const forfeit = withheld.forfeitOf.get(who) ?? 0n;
      const lock = revealedAll.lockOf.get(who) ?? 0n;
      if (forfeit < lock) {
        i8 = false;
        saved = saved.add(Rational.of(lock - forfeit));
      }
    }
  }
  const excess = base.expected.beforeRegistration.sub(everyone.expected.beforeRegistration);
  const checked = exactCellOf({
    strategyId: id,
    cellId: cellId(cell),
    expected: { ...base.expected, afterRegistration: base.expected.beforeRegistration },
    benchmark: everyone.expected.beforeRegistration,
    firstAllowance: toUnits(cell.firstAllowance),
    chargeRegistration: false,
  });
  const bound: BoundCell | undefined =
    cell.plan !== "late-direction" || f === undefined ? undefined : { strategyId: id, cellId: cellId(cell), metric: "f", value: fraction(f.numerator, f.denominator), ...(i8 ? {} : { zeroToleranceViolations: 1 }) };
  return {
    strategyId: id,
    cellId: cellId(cell),
    cell: i8 ? checked : { ...checked, zeroToleranceViolations: 1 },
    bound,
    figures: {
      /** C: the expected cost at no depth (drag cost, fees of every identity, forfeit of the withheld group). */
      costAtNoDepth: exactText(cost),
      withheldForfeits: exactText(base.expected.forfeits),
      /** G: the expected gain per share, with the late choice (a fraction of a share). */
      gainPerShareWithOption: exactText(gain.mul(Rational.of(WAD))),
      depthAtZeroProfit: crossing === undefined ? "never" : exactText(crossing),
      publishedSafeDepth: published === undefined ? "none" : exactText(published.floor()),
      /** published safe depth / D*, a plain number (see the header): "0" when the drag never pays, "unbounded" when it pays at every depth. */
      f: f === undefined ? "undefined" : f.equals(UNBOUNDED) ? "unbounded" : exactText(f.mul(Rational.of(WAD))),
      depthRatioLiteral: crossing === undefined || published === undefined ? "never" : exactText(crossing.div(published).mul(Rational.of(WAD))),
      withholdingSavedOverRevealingAll: exactText(excess),
      withheldForfeitAtLeastLock: String(i8),
      lockShortfall: exactText(saved),
    },
    calls: { ...base.calls },
    shadowChecks: base.shadowChecks + probe.shadowChecks + everyone.shadowChecks,
  };
}

/** The expected profit of the cell's plan at a depth of `shares` (a decimal string), before registration: the curve, point by point. */
export function profitAt(cell: Cell, depthShares: string): Rational {
  return expectation(cell, setupOf(cell), toUnits(depthShares), cell.plan).expected.beforeRegistration;
}
