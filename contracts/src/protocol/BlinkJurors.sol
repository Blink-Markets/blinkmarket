// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IBlinkJurors} from "./interfaces/IBlinkJurors.sol";
import {IBlinkRegistry} from "./interfaces/IBlinkRegistry.sol";
import {IBlinkMarkets} from "./interfaces/IBlinkMarkets.sol";
import {IBlinkPriceSource} from "./interfaces/IBlinkPriceSource.sol";
import {GenerationAddresses, Params, Role} from "./BlinkTypes.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Checkpoints} from "@openzeppelin/contracts/utils/structs/Checkpoints.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @dev Token held here splits three ways, tracked apart: staked (checkpointed), pending unstakes, and slashed
/// tokens awaiting `reward`. token.balanceOf(this) >= totalStaked() + totalPending + undistributedSlashed.
contract BlinkJurors is IBlinkJurors, ReentrancyGuard {
    using SafeERC20 for IERC20;
    using Checkpoints for Checkpoints.Trace208;

    error WrongChain();
    error WrongAddress();
    error UnauthorizedCaller();
    error NotRegistered();
    error InvalidAmount();
    error InsufficientStake();
    error CooldownActive();
    error NothingToWithdraw();
    error UnstakeBreaksSecurity();
    error RewardNotFunded();
    error InsufficientSlashed();
    error OpenVotes();
    error NoOpenVote();

    event Staked(address indexed juror, uint256 amount);
    event UnstakeRequested(address indexed juror, uint256 amount, uint256 unlockAt);
    event UnstakeWithdrawn(address indexed juror, uint256 amount);
    event RewardNotified(address indexed from, uint256 amount, uint256 rewardPerToken, uint256 rewardRate, uint256 periodFinish);
    event RewardsClaimed(address indexed juror, uint256 amount);
    event Slashed(address indexed juror, uint256 requested, uint256 slashed, address indexed to);
    event JurorRewarded(address indexed juror, uint256 amount);
    event RewardsForfeited(uint256 amount);
    event VoteLocked(address indexed juror, uint256 openVotes);
    event VoteUnlocked(address indexed juror, uint256 openVotes);
    event EligibilityChanged(address indexed juror, uint8 mask);

    struct Unstake {
        uint256 amount;
        uint256 unlockAt;
    }

    uint256 private constant REWARD_PRECISION = 1e36;
    uint256 private constant RATE_PRECISION = 1e18;
    uint256 private constant LEVELS = 4;
    uint256 private constant STAKE_BITS = 200;
    uint256 private constant STAKE_MASK = (uint256(1) << STAKE_BITS) - 1;
    // A credit record packs its value in the low CREDIT_BITS bits and the registry's `updatedAt` above them. A value that
    // does not fit saturates: every threshold fits in 32 bits, so a saturated value still meets it after the most halvings.
    uint256 private constant CREDIT_BITS = 160;
    uint256 private constant CREDIT_MASK = (uint256(1) << CREDIT_BITS) - 1;
    // The registry zeroes a credit after this many halvings (its MAX_DECAY_SHIFT)
    uint256 private constant MAX_DECAY_SHIFT = 32;
    uint256 public constant REWARD_STREAM_SECONDS = 7 days;
    uint256 private constant MIN_STREAM_SECONDS = 1 days;

    IBlinkRegistry public immutable registry;
    address public immutable markets;
    address public immutable resolution;
    IERC20 public immutable token;
    IERC20 public immutable collateral;
    IBlinkPriceSource public immutable priceSource;
    address public immutable treasury;

    // A juror's checkpoint packs its stake in the low STAKE_BITS bits and, above them, the mask of the levels whose
    // round credit threshold its credit met when last synced (bit L is level L). The mask is kept only for levels with
    // a non-zero threshold.
    mapping(address => Checkpoints.Trace208) private _stake;
    Checkpoints.Trace208 private _totalStake;
    // Per level, the stake of the jurors whose mask has the level's bit: the quorum base of a round that admits only
    // credited jurors. Moves with every stake change and every mask change, so it matches the masks at each timestamp.
    Checkpoints.Trace208[LEVELS] private _eligibleStake;
    // Per juror, the registry's JUROR credit record (value and `updatedAt`) written each time the registry pushes a sync:
    // the record in force at a timepoint is the credit at that timepoint, by the registry's own decay. Written whether or
    // not the juror has stake, since a juror can stake later.
    mapping(address => Checkpoints.Trace208) private _credit;
    uint256 private _thresholdCache; // see _config
    // one aggregate request per juror: a new request restarts the cooldown for the whole pending amount
    mapping(address => Unstake) public pendingUnstake;
    uint256 public totalPending;
    uint256 public undistributedSlashed;

    // jurors with a vote in an unsettled dispute cannot withdraw (resolution locks and unlocks)
    mapping(address => uint256) public openVotes;

    // bUSD streams linearly over REWARD_STREAM_SECONDS (Synthetix StakingRewards); rewardRate is scaled by RATE_PRECISION
    uint256 public rewardPerTokenStored;
    uint256 public rewardRate;
    uint256 public periodFinish;
    uint256 public lastUpdateTime;
    uint256 private forfeitRemainder; // sub-micro part of stream time that elapsed with nothing staked
    // notified bUSD not yet claimed by jurors nor sent to the treasury: accrued-unclaimed + unstreamed + dust.
    // collateral.balanceOf(this) >= rewardsOwed
    uint256 public rewardsOwed;
    mapping(address => uint256) public userRewardPerTokenPaid;
    mapping(address => uint256) public rewards;

    constructor(GenerationAddresses memory a) {
        if (block.chainid != 84532) revert WrongChain();
        if (
            a.jurors != address(this) || a.registry == address(0) || a.markets == address(0)
                || a.resolution == address(0) || a.collateral == address(0) || a.token == address(0)
                || a.priceSource == address(0) || a.treasury == address(0)
        ) revert WrongAddress();
        registry = IBlinkRegistry(a.registry);
        markets = a.markets;
        resolution = a.resolution;
        token = IERC20(a.token);
        collateral = IERC20(a.collateral);
        priceSource = IBlinkPriceSource(a.priceSource);
        treasury = a.treasury;
    }

    function stake(uint256 amount) external nonReentrant {
        if (!registry.isRegistered(msg.sender)) revert NotRegistered();
        if (amount == 0) revert InvalidAmount();
        _settle(msg.sender);
        (uint256 current,) = _unpack(_stake[msg.sender].latest());
        _setStake(msg.sender, current + amount, _maskNow(msg.sender));
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Staked(msg.sender, amount);
    }

    function requestUnstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert InvalidAmount();
        (uint256 current, uint256 mask) = _unpack(_stake[msg.sender].latest());
        if (amount > current) revert InsufficientStake();
        _settle(msg.sender);
        _setStake(msg.sender, current - amount, mask);
        Params memory p = registry.params();
        // the stake that remains must still cover every open payout; otherwise nobody can exit below the bound
        if (attackCostMicros() * 10000 < IBlinkMarkets(markets).openPayoutTotal() * p.securityMultipleBps) {
            revert UnstakeBreaksSecurity();
        }
        Unstake storage u = pendingUnstake[msg.sender];
        u.amount += amount;
        u.unlockAt = block.timestamp + p.jurorUnstakeCooldown;
        totalPending += amount;
        emit UnstakeRequested(msg.sender, amount, u.unlockAt);
    }

    function withdrawUnstaked() external nonReentrant {
        Unstake memory u = pendingUnstake[msg.sender];
        if (u.amount == 0) revert NothingToWithdraw();
        if (block.timestamp < u.unlockAt) revert CooldownActive();
        if (openVotes[msg.sender] > 0) revert OpenVotes();
        delete pendingUnstake[msg.sender];
        totalPending -= u.amount;
        token.safeTransfer(msg.sender, u.amount);
        emit UnstakeWithdrawn(msg.sender, u.amount);
    }

    function claimRewards() external nonReentrant {
        _settle(msg.sender);
        uint256 amount = rewards[msg.sender];
        if (amount == 0) return;
        rewards[msg.sender] = 0;
        rewardsOwed -= amount;
        collateral.safeTransfer(msg.sender, amount);
        emit RewardsClaimed(msg.sender, amount);
    }

    function stakeAt(address juror, uint256 timepoint) external view returns (uint256) {
        (uint256 amount,) = _unpack(_stake[juror].upperLookupRecent(_key(timepoint)));
        return amount;
    }

    function slashableStake(address juror) external view returns (uint256) {
        (uint256 amount,) = _unpack(_stake[juror].latest());
        return amount + pendingUnstake[juror].amount;
    }

    /// @dev Zero for a level that has no round credit threshold (a round of that level admits every juror, so its
    /// quorum is measured on `totalStakeAt`) and for a level above the last.
    function eligibleStakeAt(uint8 level, uint256 timepoint) external view returns (uint256) {
        if (level >= LEVELS) return 0;
        return _eligibleStake[level].upperLookupRecent(_key(timepoint));
    }

    /// @dev Whether the juror's credit at `timepoint` met the round credit threshold of `level`, exactly as the registry's
    /// `creditOf` would have returned it then: its credit record in force at `timepoint`, decayed to `timepoint`. A level
    /// without a threshold is never eligible (a round of that level admits everyone and does not ask).
    function eligibleAt(address juror, uint8 level, uint256 timepoint) external view returns (bool) {
        if (level >= LEVELS) return false;
        uint256 config = _configView();
        uint256 threshold = config >> (level * 32) & type(uint32).max;
        if (threshold == 0) return false;
        uint208 record = _credit[juror].upperLookupRecent(_key(timepoint)); // none yet: credit zero, below the threshold
        return _creditAt(record, timepoint, config >> 192) >= threshold;
    }

    /// @dev Credit changes on its own (it halves every period), so the mask is as fresh as the last sync; the credit record
    /// is exact. A mask that is too high (decayed credit) never counts more than all the stake in a quorum and cannot admit
    /// a juror, because `eligibleAt` reads the credit record; a mask that is too low leaves the juror out of a round, in
    /// its quorum base and in its votes. The credit record is written even when the juror has no stake (it can stake
    /// later); the mask only when it has some: `stake` computes it.
    function syncEligibility(address juror) external {
        (uint256 value, uint256 updatedAt) = registry.creditRecord(juror, Role.JUROR);
        uint208 record = _packCredit(value, updatedAt);
        if (_credit[juror].latest() != record) _credit[juror].push(uint48(block.timestamp), record);
        (uint256 amount, uint256 mask) = _unpack(_stake[juror].latest());
        if (amount == 0) return;
        uint256 config = _config();
        uint256 fresh = _maskFor(config, _creditAt(record, block.timestamp, config >> 192));
        if (fresh != mask) _setStake(juror, amount, fresh);
    }

    function totalStakeAt(uint256 timepoint) external view returns (uint256) {
        return _totalStake.upperLookupRecent(_key(timepoint));
    }

    function totalStaked() public view returns (uint256) {
        return _totalStake.latest();
    }

    /// @dev The cost of the stake that can carry a level-0 round: just over half of the level-0 quorum, not half of all
    /// stake. Multiplied first, divided once, so it rounds down (the conservative side).
    /// The result is in the unit of `priceSource.tokenPriceMicros()`, and createMarket and requestUnstake compare it with
    /// payouts in collateral base units. So the price must be collateral base units per 1e18 token units: 1e6 a unit for
    /// the 6-decimal bUSD, 1e18 a unit for 18-decimal shares. No contract checks it. A price in 6 decimals on an
    /// 18-decimal collateral blocks every market; one in 18 decimals on a 6-decimal collateral removes the bound silently.
    function attackCostMicros() public view returns (uint256) {
        return totalStaked() * priceSource.tokenPriceMicros() * registry.params().quorumBps[0] / (1e18 * 10_000 * 2);
    }

    /// @dev Streams the amount. With no stream running it starts a full REWARD_STREAM_SECONDS period. A running
    /// stream keeps its end and takes the amount on top of the unstreamed remainder, at a higher rate, so a small
    /// top-up cannot push the end back; only when less than MIN_STREAM_SECONDS remain is the end moved out to that
    /// minimum, so the amount never streams in a rush. With nothing staked the amount goes straight to the
    /// treasury, as does stream time that elapses with nothing staked, so a later staker never collects a past
    /// window.
    function notifyReward(uint256 busdAmount) external nonReentrant {
        if (msg.sender != markets && msg.sender != resolution) revert UnauthorizedCaller();
        if (busdAmount == 0) return; // a zero juror share must not block the caller's settlement
        _accrue();
        if (collateral.balanceOf(address(this)) < rewardsOwed + busdAmount) revert RewardNotFunded();
        if (_totalStake.latest() == 0) {
            _toTreasury(busdAmount);
            return;
        }
        rewardsOwed += busdAmount;
        uint256 remaining = block.timestamp < periodFinish ? periodFinish - block.timestamp : 0;
        uint256 leftover = remaining * rewardRate;
        uint256 duration = remaining == 0 ? REWARD_STREAM_SECONDS : Math.max(remaining, MIN_STREAM_SECONDS);
        // the rate rounds down, so the stream never pays more than was notified; the dust stays in rewardsOwed
        rewardRate = (busdAmount * RATE_PRECISION + leftover) / duration;
        lastUpdateTime = block.timestamp;
        periodFinish = block.timestamp + duration;
        emit RewardNotified(msg.sender, busdAmount, rewardPerTokenStored, rewardRate, periodFinish);
    }

    function unstreamedRewards() external view returns (uint256) {
        return block.timestamp < periodFinish ? (periodFinish - block.timestamp) * rewardRate / RATE_PRECISION : 0;
    }

    /// @dev Takes from stake first, then from a pending unstake so requesting an exit cannot dodge a slash.
    /// Capped at what the juror still has so a slash never reverts resolution. Tokens sent to this contract
    /// stay here as undistributedSlashed.
    function slash(address juror, uint256 amount, address to) external nonReentrant {
        if (msg.sender != resolution) revert UnauthorizedCaller();
        _settle(juror);
        (uint256 staked, uint256 mask) = _unpack(_stake[juror].latest());
        uint256 fromStake = Math.min(amount, staked);
        uint256 fromPending = Math.min(amount - fromStake, pendingUnstake[juror].amount);
        uint256 taken = fromStake + fromPending;
        if (taken == 0) return;
        if (fromStake > 0) _setStake(juror, staked - fromStake, mask);
        if (fromPending > 0) {
            pendingUnstake[juror].amount -= fromPending;
            totalPending -= fromPending;
        }
        if (to == address(this)) undistributedSlashed += taken;
        else token.safeTransfer(to, taken);
        emit Slashed(juror, amount, taken, to);
    }

    function reward(address juror, uint256 tokenAmount) external nonReentrant {
        if (msg.sender != resolution) revert UnauthorizedCaller();
        if (tokenAmount > undistributedSlashed) revert InsufficientSlashed();
        undistributedSlashed -= tokenAmount;
        token.safeTransfer(juror, tokenAmount);
        emit JurorRewarded(juror, tokenAmount);
    }

    function lockVote(address juror) external {
        if (msg.sender != resolution) revert UnauthorizedCaller();
        openVotes[juror] += 1;
        emit VoteLocked(juror, openVotes[juror]);
    }

    function unlockVote(address juror) external {
        if (msg.sender != resolution) revert UnauthorizedCaller();
        if (openVotes[juror] == 0) revert NoOpenVote();
        openVotes[juror] -= 1;
        emit VoteUnlocked(juror, openVotes[juror]);
    }

    /// @dev Moves the stream up to now: into the per-token accumulator, or to the treasury if nothing is staked.
    /// Runs before every stake change.
    function _accrue() private {
        uint256 to = Math.min(block.timestamp, periodFinish);
        uint256 from = lastUpdateTime;
        if (to <= from) return;
        lastUpdateTime = to;
        uint256 streamed = (to - from) * rewardRate;
        uint256 total = _totalStake.latest();
        if (total > 0) {
            rewardPerTokenStored += Math.mulDiv(streamed, REWARD_PRECISION / RATE_PRECISION, total);
            return;
        }
        streamed += forfeitRemainder;
        forfeitRemainder = streamed % RATE_PRECISION;
        uint256 forfeited = streamed / RATE_PRECISION;
        if (forfeited == 0) return;
        rewardsOwed -= forfeited;
        _toTreasury(forfeited);
    }

    function _toTreasury(uint256 amount) private {
        collateral.safeTransfer(treasury, amount);
        emit RewardsForfeited(amount);
    }

    function _settle(address juror) private {
        _accrue();
        uint256 delta = rewardPerTokenStored - userRewardPerTokenPaid[juror];
        if (delta == 0) return;
        (uint256 amount,) = _unpack(_stake[juror].latest());
        rewards[juror] += Math.mulDiv(amount, delta, REWARD_PRECISION);
        userRewardPerTokenPaid[juror] = rewardPerTokenStored;
    }

    /// @dev Writes the juror's new stake and mask, and moves the totals by the difference: the all-stake total, and the
    /// total of each level whose bit the juror held or now holds.
    function _setStake(address juror, uint256 newStake, uint256 newMask) private {
        (uint256 oldStake, uint256 oldMask) = _unpack(_stake[juror].latest());
        uint48 key = uint48(block.timestamp);
        _stake[juror].push(key, _pack(newStake, newMask));
        if (newStake != oldStake) _totalStake.push(key, SafeCast.toUint208(_totalStake.latest() - oldStake + newStake));
        if (oldMask | newMask != 0) {
            for (uint256 level; level < LEVELS; ++level) {
                uint256 was = oldMask >> level & 1 == 1 ? oldStake : 0;
                uint256 now_ = newMask >> level & 1 == 1 ? newStake : 0;
                if (was == now_) continue;
                _eligibleStake[level].push(key, SafeCast.toUint208(_eligibleStake[level].latest() - was + now_));
            }
        }
        if (newMask != oldMask) emit EligibilityChanged(juror, uint8(newMask));
    }

    /// @dev The levels whose round credit threshold (non-zero) the juror's credit meets now.
    function _maskNow(address juror) private returns (uint256) {
        return _maskFor(_config(), registry.creditOf(juror, Role.JUROR));
    }

    function _maskFor(uint256 config, uint256 credit) private pure returns (uint256 mask) {
        for (uint256 level; level < LEVELS; ++level) {
            uint256 threshold = config >> (level * 32) & type(uint32).max;
            if (threshold != 0 && credit >= threshold) mask |= uint256(1) << level;
        }
    }

    /// @dev The four round credit thresholds, 32 bits each, and above bit 192 the credit half-life, as the registry sets
    /// them at deployment and never changes them. Read once and kept: copying the whole parameter set costs more than
    /// every other step of a sync.
    function _config() private returns (uint256 packed) {
        packed = _thresholdCache;
        if (packed != 0) return packed;
        packed = _readConfig();
        _thresholdCache = packed;
    }

    function _configView() private view returns (uint256 packed) {
        packed = _thresholdCache;
        if (packed == 0) packed = _readConfig();
    }

    function _readConfig() private view returns (uint256 packed) {
        Params memory p = registry.params();
        uint32[4] memory t = p.roundCreditThreshold;
        packed = uint256(1) << 128 | uint256(t[0]) | uint256(t[1]) << 32 | uint256(t[2]) << 64 | uint256(t[3]) << 96
            | uint256(p.creditHalfLife) << 192;
    }

    function _packCredit(uint256 value, uint256 updatedAt) private pure returns (uint208) {
        return SafeCast.toUint208(updatedAt << CREDIT_BITS | Math.min(value, CREDIT_MASK));
    }

    /// @dev The registry's `creditOf` of a credit record at `at` (not before the record's `updatedAt`).
    function _creditAt(uint208 record, uint256 at, uint256 halfLife) private pure returns (uint256) {
        uint256 shift = (at - (uint256(record) >> CREDIT_BITS)) / halfLife;
        return shift >= MAX_DECAY_SHIFT ? 0 : (uint256(record) & CREDIT_MASK) >> shift;
    }

    function _pack(uint256 amount, uint256 mask) private pure returns (uint208) {
        if (amount > STAKE_MASK) revert InvalidAmount();
        return SafeCast.toUint208(mask << STAKE_BITS | amount);
    }

    function _unpack(uint208 packed) private pure returns (uint256 amount, uint256 mask) {
        amount = uint256(packed) & STAKE_MASK;
        mask = uint256(packed) >> STAKE_BITS;
    }

    function _key(uint256 timepoint) private pure returns (uint48) {
        return uint48(Math.min(timepoint, type(uint48).max));
    }
}
