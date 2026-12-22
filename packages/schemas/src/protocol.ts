import { z } from "zod";
import { Address, Hash, Uint256 } from "./core.ts";
import type { ResolutionRules } from "./protocol-params.ts";

// Read-model types for the P1 protocol. Times are unix seconds as number; uint256 values are
// decimal strings; addresses are lowercase 0x hex.
const Uint = Uint256;

export const RoleName = z.enum([
  "CREATOR",
  "MAKER",
  "TAKER",
  "FORECASTER",
  "TRADER",
  "PROPOSER",
  "CHALLENGER",
  "JUROR",
]); // every name of every generation; `roleNamesOf` gives a deployment's numbers
export type RoleName = z.infer<typeof RoleName>;

const roleNames: Record<ResolutionRules, readonly (RoleName | null)[]> = {
  "p2-alpha-1": ["CREATOR", "MAKER", "TAKER", "FORECASTER", "PROPOSER", "CHALLENGER", "JUROR"],
  current: ["CREATOR", "MAKER", "TRADER", null, "PROPOSER", "CHALLENGER", "JUROR"],
};
/** The names of a deployment's role numbers, by number; null is a retired number. Absent rules mean current. */
export const roleNamesOf = (rules: ResolutionRules = "current") => roleNames[rules];
/** The role that fills quotes and the role that forecasts: one since p2-alpha-1, which has two. */
export const participantRolesOf = (
  rules: ResolutionRules = "current",
): { trade: RoleName; forecast: RoleName } =>
  rules === "p2-alpha-1"
    ? { trade: "TAKER", forecast: "FORECASTER" }
    : { trade: "TRADER", forecast: "TRADER" };
export const MarketStateName = z.enum([
  "PENDING",
  "OPEN",
  "PROPOSED",
  "DISPUTED",
  "FINAL",
  "CANCELLED",
]);
export type MarketStateName = z.infer<typeof MarketStateName>;
export const OutcomeName = z.enum(["YES", "NO", "INVALID"]);
export type OutcomeName = z.infer<typeof OutcomeName>;
export const ClassName = z.enum(["A", "B", "C"]);
export type ClassName = z.infer<typeof ClassName>;

export const IndexHealth = z.object({
  headBlock: z.number(),
  indexedBlock: z.number(),
  lagSeconds: z.number(),
  stale: z.boolean(),
});
export type IndexHealth = z.infer<typeof IndexHealth>;

export const ProtocolAccount = z.object({
  address: Address,
  registered: z.boolean(),
  // Only the roles the deployment has.
  roles: z.partialRecord(
    RoleName,
    z.object({
      stakeMicros: Uint,
      active: z.boolean(),
      exitRequestedAt: z.number().nullable(),
      openObligations: z.number(),
    }),
  ),
  // Stored value; decay is applied by ProtocolReader.creditAt().
  credit: z.partialRecord(
    RoleName,
    z.object({ value: z.number(), updatedAt: z.number() }),
  ),
});
export type ProtocolAccount = z.infer<typeof ProtocolAccount>;

export const ProtocolMarket = z.object({
  marketId: Uint,
  creator: Address,
  class: ClassName,
  state: MarketStateName,
  templateId: Hash,
  specHash: Hash,
  specUri: z.string(),
  replay: z.boolean(),
  openAt: z.number(),
  closeAt: z.number(),
  proposalDeadline: z.number(),
  hardDeadline: z.number(),
  maxPairs: Uint,
  mintedPairs: Uint,
  escrowMicros: Uint,
  feePoolMicros: Uint,
  finalOutcome: OutcomeName.nullable(),
  feesDistributed: z.boolean(),
  creationChallenged: z.boolean(),
});
export type ProtocolMarket = z.infer<typeof ProtocolMarket>;

export const MakerState = z.object({
  address: Address,
  freeMicros: Uint,
  epoch: Uint,
});
export type MakerState = z.infer<typeof MakerState>;

export const DigestStatus = z.enum(["UNUSED", "CONSUMED", "CANCELLED"]);
export type DigestStatus = z.infer<typeof DigestStatus>;

export const Anchor = z.object({
  root: Hash,
  by: Address,
  anchoredAt: z.number(),
});
export type Anchor = z.infer<typeof Anchor>;

// ---- Resolution, jurors and fees (read models of BlinkResolution, BlinkJurors, BlinkMarkets) ----

/**
 * A dispute choice as the contract stores it: 0 is YES, 1 is NO and 2 is INVALID (a p2-alpha-1
 * deployment has no 2); in a creation dispute 1 upholds the challenge and 0 rejects it.
 */
export const Choice = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type Choice = z.infer<typeof Choice>;
export const DisputeKindName = z.enum(["CREATION", "RESULT"]);
export type DisputeKindName = z.infer<typeof DisputeKindName>;

export const ProtocolProposal = z.object({
  marketId: Uint,
  proposer: Address,
  outcome: OutcomeName,
  bondMicros: Uint,
  challengeEnd: z.number(),
  evidenceHash: Hash,
  evidenceUri: z.string(),
  proposedAt: z.number(),
});
export type ProtocolProposal = z.infer<typeof ProtocolProposal>;

export const ProtocolDispute = z.object({
  disputeId: Uint,
  marketId: Uint,
  kind: DisputeKindName,
  ground: z.number(),
  challenger: Address,
  evidenceHash: Hash,
  /** Unique attempt number: restarts count, so it can exceed the appeal level. */
  currentRound: z.number(),
  appealRound: z.number(),
  settled: z.boolean(),
  /** The hard deadline passed before any round decided the dispute. False when a decided round was finalized, even at the deadline. */
  timedOut: z.boolean(),
  /** The answer the challenger claimed. Absent in a p2-alpha-1 deployment, whose events carry none. */
  claim: Choice.optional(),
  /** Each appeal's poster and the answer its bond backs, in order. Absent like `claim`. */
  appeals: z.array(z.object({ appellant: Address, choice: Choice })).optional(),
  /** The latest decided round's leading choice, once the dispute is settled; null while open and when `timedOut`. */
  finalChoice: Choice.nullable(),
});
export type ProtocolDispute = z.infer<typeof ProtocolDispute>;

export const ProtocolRound = z.object({
  disputeId: Uint,
  round: z.number(),
  level: z.number(),
  snapshotAt: z.number(),
  commitEnd: z.number(),
  revealEnd: z.number(),
  appealEnd: z.number(),
  committedWeight: Uint,
  /** Revealed weight per choice: [YES, NO, INVALID]; a p2-alpha-1 deployment has [YES, NO]. */
  revealedWeight: z.union([z.tuple([Uint, Uint, Uint]), z.tuple([Uint, Uint])]),
  committers: z.number(),
  revealers: z.number(),
  /** Meaningful once `settled` and not `restarted`; 0 before that, as in the contract. */
  leadingChoice: Choice,
  restarted: z.boolean(),
  settled: z.boolean(),
  creditThreshold: z.number(),
});
export type ProtocolRound = z.infer<typeof ProtocolRound>;

export const ProtocolVote = z.object({
  disputeId: Uint,
  round: z.number(),
  juror: Address,
  weight: Uint,
  revealed: z.boolean(),
  /** null until the VoteRevealed event. */
  choice: Choice.nullable(),
  settled: z.boolean(),
  /** Juror tokens slashed by VoteSettled events: into the juror pool, or to the treasury for a vote the hard deadline cut off. */
  slashed: Uint,
  /** Juror tokens rewarded by VoteSettled events. */
  reward: Uint,
});
export type ProtocolVote = z.infer<typeof ProtocolVote>;

export const JurorState = z.object({
  address: Address,
  /** Juror tokens staked and counted for weight. */
  staked: Uint,
  /** Juror tokens in the unstake cooldown (still slashable). */
  pendingUnstake: Uint,
  /** Unix seconds when the pending unstake can be withdrawn; 0 when nothing is pending. */
  unstakeReadyAt: z.number(),
  openVotes: z.number(),
  /** bUSD reward-stream earnings settled to the juror and not yet claimed. */
  rewardsOwed: Uint,
});
export type JurorState = z.infer<typeof JurorState>;

export const FeeBreakdown = z.object({
  marketId: Uint,
  poolMicros: Uint,
  /** Includes all share-rounding dust (R32), and the juror allocation when no juror stake existed (it is forwarded here). */
  treasury: Uint,
  /** Paid to the market creator; 0 when the market ended INVALID. */
  creator: Uint,
  /** Paid to the proposer, after the keeper tip; 0 when the proposal did not win or nothing was decided. */
  resolution: Uint,
  keeperTip: Uint,
  keeper: Address,
  /**
   * Juror share plus every share redirected to jurors; 0 when no juror stake existed. In the current
   * generation an INVALID market redirects nothing to jurors: it goes to the treasury.
   */
  jurors: Uint,
  bounty: Uint,
  /** The bounty recipient; null when no bounty was paid. */
  bountyWinner: Address.nullable(),
});
export type FeeBreakdown = z.infer<typeof FeeBreakdown>;
