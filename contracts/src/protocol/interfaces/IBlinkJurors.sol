// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IBlinkJurors {
    function stake(uint256 amount) external;
    function requestUnstake(uint256 amount) external;
    function withdrawUnstaked() external;
    function claimRewards() external;

    function stakeAt(address juror, uint256 timepoint) external view returns (uint256);
    function slashableStake(address juror) external view returns (uint256);
    function totalStakeAt(uint256 timepoint) external view returns (uint256);
    function totalStaked() external view returns (uint256);
    function undistributedSlashed() external view returns (uint256);
    /// @dev In base units of the collateral, whatever its decimals; the name dates from the 6-decimal bUSD. It holds only
    /// when the price source counts in the same base units (see BlinkJurors).
    function attackCostMicros() external view returns (uint256);

    /// @dev Stake of the jurors whose credit met the round threshold of `level` as of their last sync, as of `timepoint`.
    /// Kept only for levels whose threshold is non-zero; a level without one reads 0, and callers use the total. A juror
    /// whose credit decayed below the threshold stays in it until someone syncs, so it can count more than the jurors
    /// `eligibleAt` admits, never more than all the stake.
    function eligibleStakeAt(uint8 level, uint256 timepoint) external view returns (uint256);
    /// @dev Whether the juror's credit at `timepoint` met the round credit threshold of `level`: exactly what the
    /// registry's `creditOf` returned at that time, decay included, from the credit records the jurors contract keeps.
    /// False for a level without a threshold.
    function eligibleAt(address juror, uint8 level, uint256 timepoint) external view returns (bool);
    /// @dev Records the juror's current credit record, and re-evaluates its eligibility bits from its credit. Anyone may
    /// call it; the registry calls it when a juror's credit changes, and the bits' decay is applied by whoever calls it.
    function syncEligibility(address juror) external;

    // callable by markets or resolution, after transferring the bUSD in
    function notifyReward(uint256 busdAmount) external;

    // callable by resolution only
    function slash(address juror, uint256 amount, address to) external;
    function reward(address juror, uint256 tokenAmount) external;
    // callable by resolution only: while a juror has an open vote, withdrawUnstaked reverts
    function lockVote(address juror) external;
    function unlockVote(address juror) external;
}
