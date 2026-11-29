// Events of the bounty model. They mirror spec 4.2.11 by name and field; amounts and probabilities derived by the engine
// are of the engine's number type `N` (a bigint in the integer engine, a `Rational` in the exact engine). Probabilities
// are WAD values, amounts are base units. The event log is part of every vector (plan, section 2.2).

export type Outcome = "YES" | "NO" | "INVALID";

export interface BountyOpened<N> {
  readonly name: "BountyOpened";
  readonly marketId: bigint;
  readonly sponsor: string;
  readonly b0Wad: bigint;
  readonly entryFeeWad: bigint;
  readonly commitStarts: readonly bigint[];
  readonly allowances: readonly N[];
  readonly escrow: N;
  readonly attributionURI: string;
}

export interface EscrowAdded<N> {
  readonly name: "EscrowAdded";
  readonly marketId: bigint;
  readonly sponsor: string;
  readonly amount: N;
  /** The bounty's escrow X after the addition. */
  readonly escrow: N;
  /** The scaled allowances. */
  readonly allowances: readonly N[];
}

export interface ForecastCommitted<N> {
  readonly name: "ForecastCommitted";
  readonly marketId: bigint;
  readonly window: bigint;
  readonly forecaster: string;
  readonly request: N;
  readonly bandWad: bigint;
  readonly commitment: string;
  readonly deposit: N;
  readonly fee: N;
}

export interface ForecastRevealed<N> {
  readonly name: "ForecastRevealed";
  readonly marketId: bigint;
  readonly window: bigint;
  readonly forecaster: string;
  readonly reportWad: bigint;
  /** The report after clamping to the band. */
  readonly effectiveReportWad: N;
  readonly lockFull: N;
  readonly refund: N;
}

export interface WindowClosed<N> {
  readonly name: "WindowClosed";
  readonly marketId: bigint;
  readonly window: bigint;
  readonly requested: N;
  readonly revealed: N;
  readonly filled: N;
  /** P / R, rounded down; display only, no payment uses it. */
  readonly meanWad: N;
  readonly baselineBeforeWad: N;
  readonly baselineAfterWad: N;
  readonly missed: bigint;
}

export interface UnfilledReleased<N> {
  readonly name: "UnfilledReleased";
  readonly marketId: bigint;
  readonly window: bigint;
  readonly forecaster: string;
  readonly revealed: boolean;
  readonly refund: N;
  readonly kept: N;
}

export interface BountySettled<N> {
  readonly name: "BountySettled";
  readonly marketId: bigint;
  readonly outcome: Outcome;
  readonly gains: N;
  readonly losses: N;
  readonly fees: N;
  readonly forfeits: N;
  readonly sponsorRefund: N;
  readonly burned: N;
}

export interface SolvencyGuardTriggered<N> {
  readonly name: "SolvencyGuardTriggered";
  readonly marketId: bigint;
  readonly available: N;
  readonly gains: N;
}

export interface ForecastClaimed<N> {
  readonly name: "ForecastClaimed";
  readonly marketId: bigint;
  readonly window: bigint;
  readonly forecaster: string;
  readonly amount: N;
}

export interface SponsorClaimed<N> {
  readonly name: "SponsorClaimed";
  readonly marketId: bigint;
  readonly sponsor: string;
  readonly amount: N;
}

export interface ResidueBurned<N> {
  readonly name: "ResidueBurned";
  readonly marketId: bigint;
  readonly amount: N;
}

export type BountyEvent<N> =
  | BountyOpened<N>
  | EscrowAdded<N>
  | ForecastCommitted<N>
  | ForecastRevealed<N>
  | WindowClosed<N>
  | UnfilledReleased<N>
  | BountySettled<N>
  | SolvencyGuardTriggered<N>
  | ForecastClaimed<N>
  | SponsorClaimed<N>
  | ResidueBurned<N>;
