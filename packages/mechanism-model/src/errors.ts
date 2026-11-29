// Reverts of the bounty model. The names are the spec's (4.2.12, and `SecurityBoundExceeded` of `BlinkMarkets`), so a
// strategy that tries an illegal action is told why (plan, section 2.2).

export const BOUNTY_ERROR_NAMES = [
  "WrongChain",
  "MarketNotOpen",
  "BountyExists",
  "NoBounty",
  "InvalidSchedule",
  "InvalidAllowance",
  "InvalidEntryFee",
  "InvalidBaseline",
  "InvalidAmount",
  "InsufficientEscrow",
  "FundingClosed",
  "NotForecaster",
  "WindowNotOpen",
  "NotRevealPhase",
  "WindowNotOver",
  "WindowsOutOfOrder",
  "AlreadyClosed",
  "AlreadyCommitted",
  "InvalidRequest",
  "InvalidBand",
  "InvalidReport",
  "ZeroCommitment",
  "NoCommit",
  "AlreadyRevealed",
  "BadPreimage",
  "AlreadyReleased",
  "NotReleased",
  "MissedNotReleased",
  "MarketNotFinal",
  "AlreadySettled",
  "NotSettled",
  "NothingToClaim",
  "AlreadyClaimed",
  "ResidueNotReady",
  "UnexpectedTransferAmount",
  "VaultBreakerTripped",
  // From `BlinkMarkets` (spec 4.2.12, last paragraph).
  "SecurityBoundExceeded",
] as const;

export type BountyErrorName = (typeof BOUNTY_ERROR_NAMES)[number];

/** A revert of a bounty action: the state is unchanged. `error` is the spec's error name. */
export class BountyRevert extends Error {
  override readonly name = "BountyRevert";
  readonly error: BountyErrorName;
  constructor(error: BountyErrorName, detail?: string) {
    super(detail === undefined ? error : `${error}: ${detail}`);
    this.error = error;
  }
}

/**
 * The integer engine rounded an operation in the wrong direction, or by one base unit or more: the per-operation
 * shadow check of plan section 2.3 (invariant I-23) failed. This is a model bug or a spec bug, never a user error.
 */
export class ShadowMismatch extends Error {
  override readonly name = "ShadowMismatch";
}

/** A transfer asked for more shares than the sender holds. The ledger does not change. */
export class InsufficientShares extends Error {
  override readonly name = "InsufficientShares";
}

/**
 * An action carried a time earlier than the last one the engine accepted. The contracts' clock (`block.timestamp`) never
 * goes backwards, so a caller that does this is a harness bug, not a strategy: the model refuses it without changing state.
 */
export class ClockWentBackwards extends Error {
  override readonly name = "ClockWentBackwards";
}

/** A commitment that is not 32 bytes of hex. The contracts take a `bytes32`, so they have no such input; the model has strings. */
export class MalformedCommitment extends Error {
  override readonly name = "MalformedCommitment";
}
