import type { BountyParams } from "../../packages/mechanism-model/src/index.ts";
import { Q13_PARAMS, runInvariantScenarios, type RunReport } from "../../scripts/q13/scenarios.ts";

export const WAD = 10n ** 18n;
export const DAY = 86_400n;
/** Task 7's picks with the user's decisions of 2026-12-04 over Q13_PARAMS (the fields run-all reads from the sweeps' picks). */
export const PICKS: BountyParams = {
  ...Q13_PARAMS,
  minEntryFeeWad: 10n ** 14n,
  maxEntryFeeWad: 2n * 10n ** 14n,
  forecastCommitSeconds: 3_600n,
  forecastRevealSeconds: 43_200n,
  maxWindows: 24n,
  minAllowanceStepBps: 500n,
  minAllowance: 100n * WAD,
  maxFundingLead: 7n * DAY,
  minEscrowAdd: 100n * WAD,
  minCommitDeposit: 10n ** 17n,
};

/** The report of a one-scenario run with these divergence classes and these branches below the floor. */
export const reportWith = (classes: Record<string, number>, first: Record<string, number>, belowFloor: string[] = []): RunReport => ({
  ...runInvariantScenarios({ scenarios: 1, seed: 1n }),
  belowFloor,
  divergence: { scenarios: 1, classes, first, stepEdgesVerified: 0 },
});
