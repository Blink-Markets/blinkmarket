// Q13 Task 6, group 2: what the five strategies T-13a, T-13b, T-15, T-31 and T-39 share, on top of `g1-arena.ts`.
//
// A "sponsored cell" is one bounty with a fixed list of plays (who commits what, in which window, with which report) that is
// played to the settlement at one outcome (YES, NO or INVALID) on the model's own harness. The settlement's sums (G, L, F, M,
// the refund, the burn) are read from the engine's `BountySettled` event, never typed in; the sponsor's net is read from the
// ledger, as every identity's is.
//
// Nothing here decides a verdict and no threshold is written here.

import { Rational, type BountyEvent, type Outcome } from "../../../packages/mechanism-model/src/index.ts";
import { Arena, bandFor, exactCellOf, expectedNet, inShares, toUnits, type OutcomeNet, type Play } from "./g1-arena.ts";
import type { ExactCell } from "../verdict.ts";

/** One commit of a sponsored cell: which identity, in which window, how much, which report and band. */
export interface SponsoredPlay {
  readonly id: number;
  readonly window: number;
  /** Shares, as a decimal string. */
  readonly request: string;
  /** A probability, as a decimal string. */
  readonly report: string;
  /** The band as a decimal string; the smallest band that contains the report when absent (decided at the window's baseline). */
  readonly band?: string | undefined;
  /** Default true. */
  readonly reveal?: boolean | undefined;
}

export interface SponsoredConfig {
  readonly b0: string;
  readonly entryFeeRate: string;
  /** B_1 .. B_T, shares as decimal strings. */
  readonly allowances: readonly string[];
  readonly plays: readonly SponsoredPlay[];
  /** How many identities the arena has (at least the largest id + 1). */
  readonly identities: number;
  readonly exact?: boolean | undefined;
  readonly onShadow?: ConstructorParameters<typeof Arena>[0]["onShadow"];
}

/** What the engine settled: every number comes from the `BountySettled` event of the run. */
export interface Settled {
  readonly outcome: Outcome;
  readonly gains: bigint;
  readonly losses: bigint;
  readonly fees: bigint;
  readonly forfeits: bigint;
  readonly sponsorRefund: bigint;
  readonly burned: bigint;
}

export interface SponsoredRun {
  readonly arena: Arena;
  readonly outcome: Outcome;
  readonly settled: Settled;
  /** X: the escrow the sponsor deposited. */
  readonly escrow: bigint;
  /** What the sponsor gained: its refund minus X. */
  readonly sponsorNet: bigint;
}

export function settledOf(events: readonly BountyEvent<bigint>[]): Settled {
  const found = events.filter((event): event is Extract<BountyEvent<bigint>, { name: "BountySettled" }> => event.name === "BountySettled");
  if (found.length !== 1) throw new Error(`expected one BountySettled event, found ${found.length}`);
  const e = found[0]!;
  return { outcome: e.outcome, gains: e.gains, losses: e.losses, fees: e.fees, forfeits: e.forfeits, sponsorRefund: e.sponsorRefund, burned: e.burned };
}

/** Plays the cell's plays window by window (commits in the order given, then reveals), then settles at `outcome`. */
export function playSponsored(config: SponsoredConfig, outcome: Outcome, between?: (arena: Arena, window: number) => void): SponsoredRun {
  const allowances = config.allowances.map(toUnits);
  const arena = new Arena({
    b0Wad: toUnits(config.b0),
    entryFeeWad: toUnits(config.entryFeeRate),
    allowances,
    identities: config.identities,
    ...(config.exact === true ? { exact: true } : {}),
    ...(config.onShadow === undefined ? {} : { onShadow: config.onShadow }),
  });
  for (let t = 1; t <= allowances.length; t++) {
    const here = config.plays.filter((p) => p.window === t);
    if (here.length > 0) {
      const baseline = arena.baselineBefore(t);
      const plays: Play[] = here.map((p) => ({
        id: p.id,
        request: toUnits(p.request),
        report: toUnits(p.report),
        band: p.band === undefined ? bandFor(toUnits(p.report), baseline) : toUnits(p.band),
        ...(p.reveal === false ? { reveal: false } : {}),
      }));
      arena.playWindow(t, plays);
    }
    between?.(arena, t);
  }
  arena.finish(outcome);
  return { arena, outcome, settled: settledOf(arena.events), escrow: arena.escrow, sponsorNet: arena.sponsorNet() };
}

/**
 * What an identity was paid from the bounty at the outcome, beyond the lock it gets back: the claim's amount minus the lock kept,
 * summed over its commits (G_own of plan 11, ruling 5). Read from the engine's claim events and the commits, not recomputed.
 */
export function ownGain(run: SponsoredRun, id: number): bigint {
  const view = run.arena.view();
  const account = run.arena.account(id);
  let total = 0n;
  for (const event of run.arena.events) {
    if (event.name !== "ForecastClaimed" || event.forecaster !== account) continue;
    const commit = view.commits.get(`${event.window}:${account}`);
    total += event.amount - (commit?.kept ?? 0n);
  }
  return total;
}

/** An exact cell for a single outcome (no weights): the strategy's net at `net` minus `benchmark`, both after registration. */
export function exactCellAt(input: {
  readonly strategyId: string;
  readonly cellId: string;
  readonly net: OutcomeNet;
  /** The benchmark's net after its own registration, base units. */
  readonly benchmark: Rational;
  readonly firstAllowance: bigint;
  readonly facts: ExactCell["facts"];
  readonly ruleInputs?: ExactCell["ruleInputs"];
  readonly invariantViolations?: number;
  readonly zeroToleranceViolations?: number;
  readonly chargeRegistration?: boolean;
}): ExactCell {
  const expected = expectedNet(Rational.ONE, input.net, input.net);
  const base = exactCellOf({
    strategyId: input.strategyId,
    cellId: input.cellId,
    expected,
    benchmark: input.benchmark,
    firstAllowance: input.firstAllowance,
    ...(input.facts === undefined ? {} : { facts: input.facts }),
    ...(input.ruleInputs === undefined ? {} : { ruleInputs: input.ruleInputs }),
    ...(input.chargeRegistration === undefined ? {} : { chargeRegistration: input.chargeRegistration }),
  });
  return { ...base, invariantViolations: input.invariantViolations ?? 0, zeroToleranceViolations: input.zeroToleranceViolations ?? 0 };
}

export { inShares };
