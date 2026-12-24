// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolBase, Vm, ONE, MICRO} from "./ProtocolBase.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {Params, GenerationAddresses, Role} from "../../src/protocol/BlinkTypes.sol";

contract StubRegistry {
    uint64 public cooldown = 3 days;
    // 2,000 lets the open payouts reach half of the stake at the 20% level-0 quorum, where the attack cost is a tenth.
    uint16 public securityBps = 2000;
    uint16 public level0QuorumBps = 2000;
    mapping(address => bool) public isRegistered;
    // the credit record the real registry keeps: `credit` as of `updatedAt`, halving every HALF_LIFE
    uint64 public constant HALF_LIFE = 10 days;
    mapping(address => uint256) public credit;
    mapping(address => uint64) public updatedAt;

    function setSecurityBps(uint16 v) external {
        securityBps = v;
    }

    function setLevel0QuorumBps(uint16 v) external {
        level0QuorumBps = v;
    }

    function setCredit(address who, uint256 value) external {
        credit[who] = value;
        updatedAt[who] = uint64(block.timestamp);
    }

    // a record as the registry leaves it after a gain: the value as of an earlier `at`
    function setRecord(address who, uint256 value, uint64 at) external {
        credit[who] = value;
        updatedAt[who] = at;
    }

    function creditRecord(address who, Role) external view returns (uint256, uint64) {
        return (credit[who], updatedAt[who]);
    }

    function creditOf(address who, Role) external view returns (uint256) {
        uint256 shift = (block.timestamp - updatedAt[who]) / HALF_LIFE;
        return shift >= 32 ? 0 : credit[who] >> shift;
    }

    function register(address who) external {
        isRegistered[who] = true;
    }

    function params() external view returns (Params memory p) {
        p.jurorUnstakeCooldown = cooldown;
        p.securityMultipleBps = securityBps;
        p.quorumBps = [level0QuorumBps, 3000, 4000, 5000];
        p.roundCreditThreshold = [uint32(0), 5, 10, 20];
        p.creditHalfLife = HALF_LIFE;
    }
}

contract StubMarkets {
    uint256 public openPayoutTotal;

    function setOpenPayoutTotal(uint256 v) external {
        openPayoutTotal = v;
    }
}

contract JurorsTest is ProtocolBase {
    bytes4 private constant WRONG_CHAIN = bytes4(keccak256("WrongChain()"));
    uint256 private constant COOLDOWN = 3 days;
    uint256 private constant HALF_LIFE = 10 days; // StubRegistry.HALF_LIFE

    StubRegistry internal registry;
    StubMarkets internal markets;
    BlinkJurors internal jurors;
    address internal resolution = actor("resolution");
    address internal alice = actor("alice");
    address internal bob = actor("bob");
    address internal carol = actor("carol");
    uint256 private constant STREAM = 7 days;
    uint256 private constant R = 604_800_000 * MICRO; // 604.8 shares: exactly 10^15 base units per second over STREAM

    function setUp() public override {
        super.setUp();
        registry = new StubRegistry();
        markets = new StubMarkets();
        jurors = new BlinkJurors(_addresses(vm.computeCreateAddress(address(this), vm.getNonce(address(this)))));
        address[3] memory who = [alice, bob, carol];
        for (uint256 i = 0; i < who.length; i++) {
            registry.register(who[i]);
            claimAs(who[i]);
            vm.prank(who[i]);
            stakeToken.approve(address(jurors), type(uint256).max);
        }
    }

    function _addresses(address jurorsAddr) internal view returns (GenerationAddresses memory a) {
        a.registry = address(registry);
        a.jurors = jurorsAddr;
        a.markets = address(markets);
        a.resolution = resolution;
        a.collateral = address(shares);
        a.treasury = treasury;
    }

    function stakeAs(address who, uint256 amount) internal {
        vm.prank(who);
        jurors.stake(amount);
    }

    // markets-side helper: shares from `from` go in first, then markets calls notifyReward
    function notify(address from, uint256 amount) internal {
        vm.prank(from);
        shares.transfer(address(jurors), amount);
        vm.prank(address(markets));
        jurors.notifyReward(amount);
    }

    // Task 10's solvency claims for this contract
    function assertSolvent() internal view {
        require(jurorsCovered(jurors), "solvency");
        require(jurors.rewardsOwed() >= jurors.unstreamedRewards(), "unstreamed within owed");
    }

    function claimed(address who) internal returns (uint256 got) {
        uint256 before = shares.balanceOf(who);
        vm.prank(who);
        jurors.claimRewards();
        got = shares.balanceOf(who) - before;
        assertSolvent();
    }

    function near(uint256 actual, uint256 expected, uint256 tol) internal pure {
        require(actual + tol >= expected && actual <= expected + tol, "not within tolerance");
    }

    // a grant is 1000 tokens a day, so a bigger stake needs several days
    function fundTokens(address who, uint256 claims) internal {
        for (uint256 i = 0; i < claims; i++) {
            if (i > 0) vm.warp(clock.now_() + 1 days);
            claimAs(who);
        }
        vm.prank(who);
        stakeToken.approve(address(jurors), type(uint256).max);
    }

    function test_stakeCheckpointsByTimestamp() public {
        uint256 t = clock.now_();
        stakeAs(alice, 100e18);
        vm.warp(t + 10);
        stakeAs(alice, 50e18);
        vm.warp(t + 20);
        eq(jurors.stakeAt(alice, t - 1), 0);
        eq(jurors.stakeAt(alice, t), 100e18);
        eq(jurors.stakeAt(alice, t + 5), 100e18);
        eq(jurors.stakeAt(alice, t + 10), 150e18);
        eq(jurors.stakeAt(alice, t + 15), 150e18);
        eq(jurors.totalStakeAt(t + 5), 100e18);
        eq(jurors.totalStakeAt(t + 10), 150e18);
        eq(jurors.totalStaked(), 150e18);
        eq(stakeToken.balanceOf(address(jurors)), 150e18);
        assertSolvent();
    }

    function test_totalStakeAtSumsJurors() public {
        uint256 t = clock.now_();
        stakeAs(alice, 100e18);
        vm.warp(t + 10);
        stakeAs(bob, 300e18);
        vm.warp(t + 20);
        eq(jurors.totalStakeAt(t + 9), 100e18);
        eq(jurors.totalStakeAt(t + 10), 400e18);
        eq(jurors.stakeAt(bob, t + 9), 0);
    }

    function test_unstakeCooldown() public {
        uint256 t = clock.now_();
        stakeAs(alice, 100e18);
        vm.warp(t + 10);
        uint256 t1 = clock.now_();
        vm.prank(alice);
        jurors.requestUnstake(40e18);
        eq(jurors.stakeAt(alice, t1), 60e18);
        eq(jurors.totalStaked(), 60e18);
        eq(jurors.totalPending(), 40e18);
        eq(stakeToken.balanceOf(alice), 1_900e18);
        assertSolvent();

        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.CooldownActive.selector);
        vm.prank(alice);
        j.withdrawUnstaked();

        vm.warp(t1 + COOLDOWN - 1);
        vm.expectRevert(BlinkJurors.CooldownActive.selector);
        vm.prank(alice);
        j.withdrawUnstaked();

        vm.warp(t1 + COOLDOWN);
        vm.prank(alice);
        jurors.withdrawUnstaked();
        eq(stakeToken.balanceOf(alice), 1_940e18);
        eq(jurors.totalPending(), 0);
        assertSolvent();

        vm.expectRevert(BlinkJurors.NothingToWithdraw.selector);
        vm.prank(alice);
        j.withdrawUnstaked();
    }

    function test_secondRequestRestartsCooldownForTheWholePending() public {
        stakeAs(alice, 100e18);
        vm.prank(alice);
        jurors.requestUnstake(10e18);
        vm.warp(block.timestamp + COOLDOWN - 1);
        vm.prank(alice);
        jurors.requestUnstake(10e18);
        uint256 t1 = clock.now_();
        vm.warp(t1 + COOLDOWN - 1);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.CooldownActive.selector);
        vm.prank(alice);
        j.withdrawUnstaked();
        vm.warp(t1 + COOLDOWN);
        vm.prank(alice);
        jurors.withdrawUnstaked();
        eq(stakeToken.balanceOf(alice), 1_920e18);
    }

    function test_unstakeBadAmounts() public {
        stakeAs(alice, 100e18);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.InvalidAmount.selector);
        vm.prank(alice);
        j.requestUnstake(0);
        vm.expectRevert(BlinkJurors.InsufficientStake.selector);
        vm.prank(alice);
        j.requestUnstake(100e18 + 1);
        vm.expectRevert(BlinkJurors.InvalidAmount.selector);
        vm.prank(alice);
        j.stake(0);
    }

    function test_unstakeRefusedWhenItBreaksSecurityBound() public {
        stakeAs(alice, 1_000e18);
        // level-0 quorum 20%: attack cost = 1000 * 0.2 / 2 = 100 shares, which the stub payout of five times that just meets
        eq(jurors.attackCostMicros(), 100 * ONE);
        markets.setOpenPayoutTotal(500 * ONE);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.UnstakeBreaksSecurity.selector);
        vm.prank(alice);
        j.requestUnstake(1);

        markets.setOpenPayoutTotal(400 * ONE); // leaves room for a 200-share exit (room 400) but not 201
        vm.prank(alice);
        jurors.requestUnstake(200e18);
        vm.expectRevert(BlinkJurors.UnstakeBreaksSecurity.selector);
        vm.prank(alice);
        j.requestUnstake(1e18);

        markets.setOpenPayoutTotal(0);
        vm.prank(alice);
        jurors.requestUnstake(800e18);
        eq(jurors.totalStaked(), 0);
        assertSolvent();
    }

    function test_attackCostIsTheStakeThatCarriesALevel0Round() public {
        stakeAs(alice, 1_000e18);
        // totalStaked * quorumBps[0] / (10_000 * 2): 1000e18 * 2000 / 20000 = 100 * ONE, a tenth of the stake
        eq(jurors.attackCostMicros(), 100 * ONE);
        registry.setLevel0QuorumBps(5000); // the level-0 quorum is read from the registry, not fixed at 20%
        eq(jurors.attackCostMicros(), 250 * ONE);
        registry.setLevel0QuorumBps(2000);
        // rounded down once: (1009e18 + 1) * 2000 / 20000 = 100.9 * ONE + 0.1
        stakeAs(bob, 9e18 + 1);
        eq(jurors.attackCostMicros(), 100 * ONE + 9 * ONE / 10);
    }

    function test_attackCostMultipliesBeforeItDivides() public {
        registry.setLevel0QuorumBps(3000);
        stakeAs(alice, 7);
        // 7 * 3000 / 20000 = 1.05, which rounds down to 1; dividing the stake first (7 / 20000) would give 0
        eq(jurors.attackCostMicros(), 1);
    }

    function test_unstakeRefusedAtTheLevel0CarryCapacity() public {
        stakeAs(alice, 1_000e18);
        // half of all stake would allow 2500 shares here; the stake that carries a level-0 round allows 500
        markets.setOpenPayoutTotal(600 * ONE);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.UnstakeBreaksSecurity.selector);
        vm.prank(alice);
        j.requestUnstake(1);

        markets.setOpenPayoutTotal(500 * ONE);
        registry.setLevel0QuorumBps(2500); // a larger level-0 quorum raises the capacity to 625 shares
        vm.prank(alice);
        jurors.requestUnstake(200e18); // the remaining 800 shares carry exactly 500
        vm.expectRevert(BlinkJurors.UnstakeBreaksSecurity.selector);
        vm.prank(alice);
        j.requestUnstake(1e18);
    }

    function test_securityMultipleScalesTheBound() public {
        stakeAs(alice, 1_000e18);
        registry.setSecurityBps(20000); // attack cost (100 shares) must be twice the open payout
        markets.setOpenPayoutTotal(50 * ONE);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.UnstakeBreaksSecurity.selector);
        vm.prank(alice);
        j.requestUnstake(1);
    }

    function test_rewardsSplitByStakeAndTime() public {
        stakeAs(alice, 100e18);
        stakeAs(bob, 300e18);
        uint256 t0 = clock.now_();
        notify(carol, 400 * ONE);
        vm.warp(t0 + STREAM);
        // each claim is at most 1 base unit below exact (final floor); the 1e18-scaled rate truncation is below 1e-9
        near(claimed(alice), 100 * ONE, 1);
        near(claimed(bob), 300 * ONE, 1);

        // a juror staking after the stream ended gets none of it
        stakeAs(carol, 400e18);
        vm.warp(clock.now_() + STREAM);
        eq(claimed(carol), 0);

        // second notify: all three stream by stake
        t0 = clock.now_();
        notify(alice, 100 * ONE);
        vm.warp(t0 + STREAM);
        near(claimed(carol), 50 * ONE, 1);
    }

    function test_rewardsAreNotPaidInstantly() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        eq(claimed(alice), 0); // nothing has streamed yet
        eq(jurors.unstreamedRewards(), R);
        vm.warp(t0 + STREAM / 2);
        eq(claimed(alice), R / 2);
        eq(jurors.unstreamedRewards(), R / 2);
    }

    function test_justInTimeStakerEarnsOnlyForTheSecondsItIsStaked() public {
        address whale = actor("whale");
        registry.register(whale);
        fundTokens(whale, 10);
        stakeAs(alice, 100e18);
        stakeAs(whale, 9_900e18); // 99% of the pool, one second before the notify
        uint256 t0 = clock.now_();
        vm.warp(t0 + 1);
        notify(carol, R);
        vm.warp(t0 + 2);
        // one second of the stream (R / 604800 = 10^15 base units) times its 99% share; paying R * 99% at once would be 598.7 shares
        eq(claimed(whale), 990 * MICRO);
        eq(claimed(alice), 10 * MICRO);
    }

    function test_stakerJoiningHalfwayGetsOnlyTheRestOfTheStream() public {
        stakeAs(alice, 100e18);
        stakeAs(bob, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM / 2);
        eq(claimed(alice), 151_200_000 * MICRO); // half the stream split two ways
        stakeAs(carol, 100e18);
        vm.warp(t0 + STREAM);
        uint256 aliceSecondHalf = claimed(alice);
        eq(aliceSecondHalf, 100_800_000 * MICRO); // half the stream split three ways
        eq(claimed(carol), aliceSecondHalf); // same stake, same window as alice's second half
        eq(claimed(bob), 252_000_000 * MICRO);
    }

    function test_notifyMidStreamKeepsThePeriodAndRaisesTheRate() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        uint256 rateBefore = jurors.rewardRate();
        vm.warp(t0 + STREAM / 2);
        notify(bob, R); // R/2 unstreamed joins R, spread over the 3.5 days left
        eq(jurors.periodFinish(), t0 + STREAM);
        require(jurors.rewardRate() > rateBefore, "rate not raised");
        eq(jurors.unstreamedRewards(), R + R / 2);
        vm.warp(t0 + STREAM);
        eq(claimed(alice), 2 * R);
        eq(jurors.rewardsOwed(), 0);
    }

    // The accumulator is scaled by 1e36 per token, so the smallest stake with the largest reward is the case that could overflow.
    function test_oneBaseUnitStakedAndAMillionSharesOfRewardDoNotOverflow() public {
        uint256 reward = 1_000_000 * ONE;
        asset.mint(carol, 1_000_000e6);
        vm.startPrank(carol);
        asset.approve(address(vault), type(uint256).max);
        vault.deposit(1_000_000e6, carol);
        vm.stopPrank();
        stakeAs(alice, 1);
        notify(carol, reward);
        vm.warp(clock.now_() + STREAM);
        near(claimed(alice), reward, 1);
        near(jurors.rewardsOwed(), 0, 1);
    }

    function test_smallTopUpDoesNotDelayTheEndOfTheStream() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        for (uint256 i = 1; i <= 5; ++i) {
            vm.warp(t0 + i * 1 days);
            notify(bob, ONE); // each dust top-up used to restart the 7 days
            eq(jurors.periodFinish(), t0 + STREAM);
        }
        vm.warp(t0 + STREAM);
        near(claimed(alice), R + 5 * ONE, 1);
        near(jurors.rewardsOwed(), 0, 1);
    }

    function test_topUpWithAtLeastADayLeftKeepsThePeriod() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM - 1 days); // exactly one day left
        notify(bob, ONE);
        eq(jurors.periodFinish(), t0 + STREAM);
    }

    function test_topUpWithLessThanADayLeftExtendsToADay() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM - 1 hours);
        uint256 now_ = clock.now_();
        notify(bob, 24 * ONE);
        eq(jurors.periodFinish(), now_ + 1 days);
        near(jurors.unstreamedRewards(), 24 * ONE + R / 168, 1); // the last hour's share of R is still unstreamed
        vm.warp(now_ + 1 days);
        near(claimed(alice), R + 24 * ONE, 1);
        near(jurors.rewardsOwed(), 0, 1);
        assertSolvent();
    }

    // the RewardNotified a top-up emits carries the stream as the contract holds it afterwards
    function _notifyAndCheckEvent(address from, uint256 amount) internal {
        vm.recordLogs();
        notify(from, amount);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != BlinkJurors.RewardNotified.selector) continue;
            ++seen;
            eq(uint256(logs[i].topics[1]), uint256(uint160(address(markets)))); // the caller of notifyReward, not who paid
            (uint256 a, uint256 rpt, uint256 rate, uint256 finish) =
                abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            eq(a, amount);
            eq(rpt, jurors.rewardPerTokenStored());
            eq(rate, jurors.rewardRate());
            eq(finish, jurors.periodFinish());
        }
        eq(seen, 1);
    }

    function test_rewardNotifiedCarriesTheFreshStream() public {
        stakeAs(alice, 100e18);
        _notifyAndCheckEvent(carol, R);
        eq(jurors.rewardRate(), R * 1e18 / STREAM);
    }

    function test_rewardNotifiedCarriesATopUpInARunningStream() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        _notifyAndCheckEvent(carol, R);
        vm.warp(t0 + STREAM / 2);
        _notifyAndCheckEvent(bob, R);
        eq(jurors.periodFinish(), t0 + STREAM);
    }

    function test_rewardNotifiedCarriesATopUpWithLessThanADayLeft() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        _notifyAndCheckEvent(carol, R);
        vm.warp(t0 + STREAM - 1 hours);
        uint256 now_ = clock.now_();
        _notifyAndCheckEvent(bob, 24 * ONE);
        eq(jurors.periodFinish(), now_ + 1 days);
    }

    function test_topUpAfterTheStreamEndedStartsAFullPeriod() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM + 3 days);
        uint256 now_ = clock.now_();
        notify(bob, ONE);
        eq(jurors.periodFinish(), now_ + STREAM);
    }

    function test_topUpOnAnEndedStreamStillPaysTheEarlierRewards() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM + 3 days);
        notify(bob, 7 * ONE);
        vm.warp(clock.now_() + STREAM);
        near(claimed(alice), R + 7 * ONE, 1);
    }

    function test_rewardAccruesAcrossStakeChanges() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(bob, 100 * ONE);
        vm.warp(t0 + STREAM);
        stakeAs(alice, 100e18); // settles the first stream before the stake doubles
        t0 = clock.now_();
        notify(bob, 100 * ONE);
        vm.warp(t0 + STREAM);
        near(claimed(alice), 200 * ONE, 2);
    }

    function test_unstakedAmountEarnsNoReward() public {
        stakeAs(alice, 100e18);
        stakeAs(bob, 100e18);
        vm.prank(alice);
        jurors.requestUnstake(100e18);
        uint256 t0 = clock.now_();
        notify(carol, 100 * ONE);
        vm.warp(t0 + STREAM);
        eq(claimed(alice), 0);
        near(claimed(bob), 100 * ONE, 1);
    }

    function test_notifyWithNoStakeGoesToTheTreasury() public {
        eq(shares.balanceOf(treasury), 0);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.RewardNotFunded.selector); // an unfunded notify cannot drain shares to the treasury
        vm.prank(address(markets));
        j.notifyReward(ONE);
        notify(carol, 60 * ONE);
        eq(shares.balanceOf(treasury), 60 * ONE);
        eq(shares.balanceOf(address(jurors)), 0);
        eq(jurors.rewardsOwed(), 0);
        stakeAs(alice, 100e18);
        vm.warp(clock.now_() + STREAM);
        eq(claimed(alice), 0); // the earlier notify is not carried to a later staker
        eq(shares.balanceOf(treasury), 60 * ONE);
    }

    function test_streamTimeWithNoStakeGoesToTheTreasury() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM / 2);
        vm.prank(alice);
        jurors.requestUnstake(100e18); // everyone leaves at the halfway mark
        eq(jurors.totalStaked(), 0);

        vm.warp(t0 + STREAM * 3 / 4);
        stakeAs(bob, 100e18); // the idle quarter goes to the treasury, not to bob
        eq(shares.balanceOf(treasury), R / 4);
        assertSolvent();

        vm.warp(t0 + STREAM);
        eq(claimed(bob), R / 4); // only the last quarter, while he was staked
        eq(claimed(alice), R / 2);
        eq(shares.balanceOf(treasury), R / 4);
        eq(jurors.rewardsOwed(), 0);
    }

    function test_streamEndingWithNoStakeGoesToTheTreasury() public {
        stakeAs(alice, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, R);
        vm.warp(t0 + STREAM / 2);
        vm.prank(alice);
        jurors.requestUnstake(100e18);
        vm.warp(t0 + STREAM + 1 days);
        stakeAs(bob, 100e18); // joins after the stream is over
        eq(shares.balanceOf(treasury), R / 2);
        vm.warp(clock.now_() + STREAM);
        eq(claimed(bob), 0);
        eq(claimed(alice), R / 2);
    }

    function test_notifyAuthAndFunding() public {
        stakeAs(alice, 100e18);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(alice);
        j.notifyReward(1);

        vm.expectRevert(BlinkJurors.RewardNotFunded.selector); // nothing transferred in
        vm.prank(address(markets));
        j.notifyReward(ONE);

        vm.prank(carol);
        shares.transfer(address(jurors), 10 * ONE);
        vm.expectRevert(BlinkJurors.RewardNotFunded.selector); // asks for more than arrived
        vm.prank(resolution);
        j.notifyReward(11 * ONE);
        vm.prank(resolution); // resolution may notify too
        j.notifyReward(10 * ONE);
        // the same shares cannot be notified twice
        vm.expectRevert(BlinkJurors.RewardNotFunded.selector);
        vm.prank(address(markets));
        j.notifyReward(ONE);
    }

    // Stake is never reward money: the one token holds stakes, pending unstakes and slashed stake, and a notify that
    // nothing was sent for cannot take any of them.
    function test_notifyWithoutFundingRevertsWhileThereIsStake() public {
        stakeAs(alice, 1_000e18);
        _expectUnfunded(500 * ONE);
    }

    function test_notifyWithoutFundingRevertsWhileThereIsOnlyAPendingUnstake() public {
        stakeAs(alice, 100e18);
        vm.prank(alice);
        jurors.requestUnstake(100e18);
        eq(jurors.totalStaked(), 0); // with nothing staked an accepted amount goes straight to the treasury
        _expectUnfunded(100 * ONE);
    }

    function test_notifyWithoutFundingRevertsWhileThereIsOnlySlashedStake() public {
        stakeAs(alice, 100e18);
        vm.prank(resolution);
        jurors.slash(alice, 100e18, address(jurors));
        eq(jurors.totalStaked() + jurors.totalPending(), 0);
        _expectUnfunded(100 * ONE);
    }

    function _expectUnfunded(uint256 amount) internal {
        BlinkJurors j = jurors;
        uint256 held = shares.balanceOf(address(jurors));
        vm.expectRevert(BlinkJurors.RewardNotFunded.selector);
        vm.prank(address(markets));
        j.notifyReward(amount);
        eq(shares.balanceOf(address(jurors)), held);
        eq(shares.balanceOf(treasury), 0);
        assertSolvent();
    }

    function test_everyJurorGetsItsStakeAndItsRewardsBack() public {
        address[3] memory who = [alice, bob, carol];
        uint256[3] memory staked = [uint256(300e18), 100e18, 100e18];
        uint256[3] memory before;
        for (uint256 i; i < 3; ++i) {
            before[i] = shares.balanceOf(who[i]);
            stakeAs(who[i], staked[i]);
        }
        address donor = actor("donor");
        claimAs(donor);
        uint256 t0 = clock.now_();
        notify(donor, 500 * ONE);
        vm.warp(t0 + STREAM);
        vm.prank(resolution);
        jurors.slash(carol, 40e18, address(jurors));
        _expectUnfunded(ONE);
        for (uint256 i; i < 3; ++i) {
            claimed(who[i]);
            uint256 left = jurors.slashableStake(who[i]);
            vm.prank(who[i]);
            jurors.requestUnstake(left);
        }
        _expectUnfunded(ONE); // nothing is staked any more: all of it is pending or slashed
        vm.warp(clock.now_() + COOLDOWN);
        for (uint256 i; i < 3; ++i) {
            vm.prank(who[i]);
            jurors.withdrawUnstaked();
            assertSolvent();
        }
        // Each has its whole stake and its part of the 500, to a base unit of rounding; carol is short the slash.
        near(shares.balanceOf(alice), before[0] + 300 * ONE, 1);
        near(shares.balanceOf(bob), before[1] + 100 * ONE, 1);
        near(shares.balanceOf(carol), before[2] + 100 * ONE - 40e18, 1);
        eq(jurors.undistributedSlashed(), 40e18);
        eq(jurors.totalStaked() + jurors.totalPending(), 0);
        // What stays is the slashed stake and rounding dust.
        near(shares.balanceOf(address(jurors)), 40e18, 3);
    }

    function test_onlyResolutionSlashes() public {
        stakeAs(alice, 100e18);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(alice);
        j.slash(alice, 10e18, address(jurors));
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(address(markets));
        j.slash(alice, 10e18, address(jurors));
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(alice);
        j.reward(alice, 1);

        uint256 t = clock.now_();
        vm.warp(t + 10);
        vm.prank(resolution);
        jurors.slash(alice, 30e18, address(jurors));
        eq(jurors.stakeAt(alice, t + 10), 70e18);
        eq(jurors.stakeAt(alice, t + 9), 100e18);
        eq(jurors.totalStakeAt(t + 10), 70e18);
        eq(jurors.totalStaked(), 70e18);
        assertSolvent();
    }

    function test_slashedTokensStayAndRewardPaysFromThem() public {
        stakeAs(alice, 100e18);
        stakeAs(bob, 100e18);
        vm.prank(resolution);
        jurors.slash(alice, 30e18, address(jurors));
        eq(stakeToken.balanceOf(address(jurors)), 200e18); // nothing left the contract
        eq(jurors.undistributedSlashed(), 30e18);
        eq(jurors.totalStaked(), 170e18);
        assertSolvent();

        vm.prank(resolution);
        jurors.reward(bob, 20e18);
        eq(stakeToken.balanceOf(bob), 1_920e18);
        eq(jurors.undistributedSlashed(), 10e18);
        eq(jurors.totalStaked(), 170e18); // reward is paid out, not restaked
        assertSolvent();

        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.InsufficientSlashed.selector);
        vm.prank(resolution);
        j.reward(bob, 10e18 + 1);
        vm.prank(resolution);
        jurors.reward(bob, 10e18);
        eq(jurors.undistributedSlashed(), 0);
        assertSolvent();
    }

    function test_slashToAnotherAddressMovesTokens() public {
        stakeAs(alice, 100e18);
        address sink = actor("sink");
        vm.prank(resolution);
        jurors.slash(alice, 30e18, sink);
        eq(stakeToken.balanceOf(sink), 30e18);
        eq(jurors.undistributedSlashed(), 0);
        eq(jurors.totalStaked(), 70e18);
        assertSolvent();
    }

    function test_slashCannotBeDodgedByRequestingUnstake() public {
        stakeAs(alice, 100e18);
        vm.prank(alice);
        jurors.requestUnstake(80e18); // 20 staked, 80 pending
        vm.prank(resolution);
        jurors.slash(alice, 50e18, address(jurors)); // 20 from stake, 30 from the pending request
        eq(jurors.totalStaked(), 0);
        eq(jurors.totalPending(), 50e18);
        eq(jurors.undistributedSlashed(), 50e18);
        assertSolvent();

        vm.warp(block.timestamp + COOLDOWN);
        vm.prank(alice);
        jurors.withdrawUnstaked();
        eq(stakeToken.balanceOf(alice), 1_950e18); // 1900 + 50 left of the request
        assertSolvent();
    }

    function test_slashIsCappedAndNeverReverts() public {
        stakeAs(alice, 100e18);
        vm.prank(resolution);
        jurors.slash(alice, 500e18, address(jurors));
        eq(jurors.totalStaked(), 0);
        eq(jurors.undistributedSlashed(), 100e18);
        vm.prank(resolution);
        jurors.slash(alice, 1e18, address(jurors)); // nothing left to take
        vm.prank(resolution);
        jurors.slash(bob, 1e18, address(jurors)); // never staked
        eq(jurors.undistributedSlashed(), 100e18);
        assertSolvent();
    }

    function test_slashKeepsAccruedRewardsAndStopsFutureOnes() public {
        stakeAs(alice, 100e18);
        stakeAs(bob, 100e18);
        uint256 t0 = clock.now_();
        notify(carol, 200 * ONE);
        vm.warp(t0 + STREAM);
        vm.prank(resolution);
        jurors.slash(alice, 100e18, address(jurors));
        t0 = clock.now_();
        notify(carol, 100 * ONE);
        vm.warp(t0 + STREAM);
        near(claimed(alice), 100 * ONE, 1); // earned before the slash
        near(claimed(bob), 200 * ONE, 1);
    }

    function test_openVoteBlocksWithdrawButNotRequestAndSlashStillBites() public {
        stakeAs(alice, 100e18);
        vm.prank(resolution);
        jurors.lockVote(alice);
        eq(jurors.openVotes(alice), 1);

        vm.prank(alice);
        jurors.requestUnstake(80e18); // still allowed
        vm.warp(clock.now_() + COOLDOWN + 1 days);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.OpenVotes.selector);
        vm.prank(alice);
        j.withdrawUnstaked();

        vm.prank(resolution); // the pending request is still slashable: 20 from stake, 30 from the request
        jurors.slash(alice, 50e18, address(jurors));
        eq(jurors.totalStaked(), 0);
        eq(jurors.totalPending(), 50e18);
        eq(jurors.undistributedSlashed(), 50e18);

        vm.expectRevert(BlinkJurors.OpenVotes.selector);
        vm.prank(alice);
        j.withdrawUnstaked();

        vm.prank(resolution);
        jurors.unlockVote(alice);
        vm.prank(alice);
        jurors.withdrawUnstaked();
        eq(stakeToken.balanceOf(alice), 1_950e18);
        assertSolvent();
    }

    function test_voteLocksCount() public {
        stakeAs(alice, 100e18);
        vm.prank(alice);
        jurors.requestUnstake(10e18);
        vm.startPrank(resolution);
        jurors.lockVote(alice);
        jurors.lockVote(alice); // two open disputes
        jurors.unlockVote(alice);
        vm.stopPrank();
        eq(jurors.openVotes(alice), 1);
        vm.warp(clock.now_() + COOLDOWN);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.OpenVotes.selector);
        vm.prank(alice);
        j.withdrawUnstaked();
        vm.prank(resolution);
        jurors.unlockVote(alice);
        vm.prank(alice);
        jurors.withdrawUnstaked();

        vm.expectRevert(BlinkJurors.NoOpenVote.selector);
        vm.prank(resolution);
        j.unlockVote(alice);
    }

    function test_onlyResolutionLocksVotes() public {
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(alice);
        j.lockVote(alice);
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(address(markets));
        j.lockVote(alice);
        vm.expectRevert(BlinkJurors.UnauthorizedCaller.selector);
        vm.prank(alice);
        j.unlockVote(alice);
    }

    function test_unregisteredCannotStake() public {
        address stranger = actor("stranger");
        claimAs(stranger);
        vm.prank(stranger);
        stakeToken.approve(address(jurors), type(uint256).max);
        BlinkJurors j = jurors;
        vm.expectRevert(BlinkJurors.NotRegistered.selector);
        vm.prank(stranger);
        j.stake(1e18);
    }

    function test_constructorChecksAddressAndChain() public {
        GenerationAddresses memory a = _addresses(actor("not-me"));
        vm.expectRevert(BlinkJurors.WrongAddress.selector);
        new BlinkJurors(a);

        a = _addresses(vm.computeCreateAddress(address(this), vm.getNonce(address(this))));
        a.registry = address(0);
        vm.expectRevert(BlinkJurors.WrongAddress.selector);
        new BlinkJurors(a);

        a = _addresses(vm.computeCreateAddress(address(this), vm.getNonce(address(this))));
        a.treasury = address(0);
        vm.expectRevert(BlinkJurors.WrongAddress.selector);
        new BlinkJurors(a);

        a = _addresses(vm.computeCreateAddress(address(this), vm.getNonce(address(this))));
        vm.chainId(1);
        vm.expectRevert(WRONG_CHAIN);
        new BlinkJurors(a);
    }

    function testFuzz_claimsNeverExceedNotified(uint96 sa, uint96 sb, uint96 reward1, uint96 reward2, uint32 gap) public {
        uint256 a = bound(sa, 1, 1_000e18);
        uint256 b = bound(sb, 1, 1_000e18);
        uint256 r1 = bound(reward1, 1, 500 * ONE); // carol funds both from her 1000 shares
        uint256 r2 = bound(reward2, 1, 500 * ONE);
        uint256 dt = bound(gap, 1, STREAM * 2);
        stakeAs(alice, a);
        notify(carol, r1);
        vm.warp(clock.now_() + dt);
        stakeAs(bob, b);
        notify(carol, r2);
        vm.warp(clock.now_() + STREAM);
        uint256 paid = claimed(alice) + claimed(bob);
        require(paid <= r1 + r2, "overpaid");
        require(r1 + r2 - paid <= 3, "dust beyond rounding"); // one base unit per claimant plus rate truncation
    }

    // a top-up never ends the stream sooner than it was, and never later than a day out unless none was running
    function testFuzz_topUpEndIsKeptOrExtendedToADay(uint96 reward2, uint32 gap) public {
        uint256 r2 = bound(reward2, 1, 400 * ONE);
        uint256 dt = bound(gap, 1, STREAM - 1);
        stakeAs(alice, 100e18);
        notify(carol, 500 * ONE);
        uint256 end = jurors.periodFinish();
        vm.warp(clock.now_() + dt);
        notify(carol, r2);
        uint256 expected = end - clock.now_() >= 1 days ? end : clock.now_() + 1 days;
        eq(jurors.periodFinish(), expected);
        vm.warp(expected);
        uint256 paid = claimed(alice);
        require(paid <= 500 * ONE + r2, "overpaid");
        require(500 * ONE + r2 - paid <= 3, "dust beyond rounding");
    }

    // whatever is notified ends up with the jurors or the treasury, even across a window with nothing staked
    function testFuzz_notifiedSplitsBetweenJurorsAndTreasury(uint96 reward1, uint32 stayFor, uint32 idleFor) public {
        uint256 r = bound(reward1, 1, 1_000 * ONE);
        uint256 stay = bound(stayFor, 1, STREAM);
        uint256 idle = bound(idleFor, 0, STREAM);
        stakeAs(alice, 100e18);
        notify(carol, r);
        vm.warp(clock.now_() + stay);
        vm.prank(alice);
        jurors.requestUnstake(100e18);
        vm.warp(clock.now_() + idle);
        stakeAs(bob, 100e18);
        vm.warp(clock.now_() + STREAM);
        uint256 total = claimed(alice) + claimed(bob) + shares.balanceOf(treasury);
        require(total <= r, "overpaid");
        require(r - total <= 6, "dust beyond rounding");
        require(shares.balanceOf(address(jurors)) - 200e18 <= 6, "stranded"); // alice's pending unstake and bob's stake
    }

    function bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        return lo + (x % (hi - lo + 1));
    }

    // credit-gated eligibility (issue #64, item 7): per-level totals of the stake of jurors whose credit meets the level's threshold

    // What the real registry does after a gain or a loss: write the credit, then tell the jurors contract.
    function _earn(address who, uint256 value) internal {
        registry.setCredit(who, value);
        jurors.syncEligibility(who);
    }

    function test_stakeFlagsTheLevelsTheCreditMeets() public {
        uint256 t = clock.now_();
        _earn(alice, 10);
        stakeAs(alice, 100e18);
        stakeAs(bob, 40e18); // no credit
        vm.warp(t + 1);
        require(!jurors.eligibleAt(alice, 0, t), "a level without a threshold is not tracked");
        require(jurors.eligibleAt(alice, 1, t), "credit 10 meets threshold 5");
        require(jurors.eligibleAt(alice, 2, t), "credit 10 meets threshold 10");
        require(!jurors.eligibleAt(alice, 3, t), "credit 10 is below threshold 20");
        require(!jurors.eligibleAt(alice, 4, t), "no such level");
        require(!jurors.eligibleAt(bob, 1, t), "no credit");
        eq(jurors.eligibleStakeAt(1, t), 100e18);
        eq(jurors.eligibleStakeAt(2, t), 100e18);
        eq(jurors.eligibleStakeAt(3, t), 0);
        eq(jurors.totalStakeAt(t), 140e18);
        eq(jurors.eligibleStakeAt(1, t - 1), 0);
        require(!jurors.eligibleAt(alice, 1, t - 1), "the credit was not there before it was written");
    }

    function test_creditGainedWithoutSyncDoesNotCount() public {
        uint256 t = clock.now_();
        stakeAs(alice, 100e18);
        registry.setCredit(alice, 10); // the jurors contract is not told
        vm.warp(t + 1);
        eq(jurors.eligibleStakeAt(1, t), 0);
        require(!jurors.eligibleAt(alice, 1, t + 1), "no record yet");
        jurors.syncEligibility(alice); // anyone may sync
        vm.warp(t + 2);
        eq(jurors.eligibleStakeAt(1, t), 0); // the earlier snapshot does not change
        eq(jurors.eligibleStakeAt(1, t + 1), 100e18);
        require(jurors.eligibleAt(alice, 2, t + 1), "synced");
        require(!jurors.eligibleAt(alice, 2, t), "the earlier snapshot does not change");
    }

    function test_decayedCreditStaysCountedButNotEligibleUntilSynced() public {
        uint256 t = clock.now_();
        _earn(alice, 10);
        stakeAs(alice, 100e18);
        vm.warp(t + 2 * HALF_LIFE); // 10 halved twice: 2, below threshold 5; nothing told the jurors
        eq(jurors.eligibleStakeAt(1, t + 2 * HALF_LIFE), 100e18); // the bit is stale high: never above all stake
        require(!jurors.eligibleAt(alice, 1, t + 2 * HALF_LIFE), "the credit record is exact without a sync");
        require(jurors.eligibleAt(alice, 1, t + HALF_LIFE), "credit 5 meets threshold 5");
        require(!jurors.eligibleAt(alice, 2, t + HALF_LIFE), "credit 5 is below threshold 10");
        jurors.syncEligibility(alice);
        vm.warp(clock.now_() + 1);
        eq(jurors.eligibleStakeAt(1, clock.now_()), 0);
        eq(jurors.eligibleStakeAt(1, t + 2 * HALF_LIFE - 1), 100e18);
        eq(jurors.totalStakeAt(clock.now_()), 100e18);
    }

    function test_eligibilityFollowsTheDecayExactlyAtEveryHalfLife() public {
        uint256 t = clock.now_();
        _earn(alice, 40); // 40, 20, 10, 5, 2, 1, 0 after each half-life
        uint256[7] memory levelsMet = [uint256(3), 3, 2, 1, 0, 0, 0];
        for (uint256 step; step < 7; ++step) {
            for (uint8 level = 1; level < 4; ++level) {
                require(jurors.eligibleAt(alice, level, t + step * HALF_LIFE) == (level <= levelsMet[step]), "at the halving");
                if (step != 0) {
                    require(
                        jurors.eligibleAt(alice, level, t + step * HALF_LIFE - 1) == (level <= levelsMet[step - 1]),
                        "a second earlier"
                    );
                }
            }
        }
        require(!jurors.eligibleAt(alice, 1, t + 100 * HALF_LIFE), "long decayed");
        require(!jurors.eligibleAt(alice, 1, type(uint256).max), "a far timepoint");
    }

    function test_decayReachesZeroAtTheMaximumShift() public {
        uint256 t = clock.now_();
        _earn(alice, type(uint256).max); // a value that does not fit the record saturates, and still meets every threshold
        require(jurors.eligibleAt(alice, 3, t), "huge credit");
        require(jurors.eligibleAt(alice, 3, t + 31 * HALF_LIFE), "31 halvings of a huge credit still meet 20");
        require(!jurors.eligibleAt(alice, 1, t + 32 * HALF_LIFE), "32 halvings is zero, as the registry has it");
    }

    function test_aRecordEachSyncKeepsTheCreditOfEveryTimepoint() public {
        uint256 t = clock.now_();
        _earn(alice, 10);
        vm.warp(t + HALF_LIFE + 3 days);
        // a gain of 10 after one half-life: the registry keeps the elapsed part of the period, so the record is 5 + 10 as of
        // t + HALF_LIFE
        registry.setRecord(alice, 5 + 10, uint64(t + HALF_LIFE));
        jurors.syncEligibility(alice);
        uint256 gainAt = clock.now_();
        require(jurors.eligibleAt(alice, 2, gainAt), "15 meets 10");
        require(!jurors.eligibleAt(alice, 3, gainAt), "15 is below 20");
        require(jurors.eligibleAt(alice, 2, t + HALF_LIFE - 1), "10 before the first halving");
        require(!jurors.eligibleAt(alice, 2, t + HALF_LIFE), "5 at the halving");
        require(jurors.eligibleAt(alice, 1, gainAt - 1), "5 just before the gain");
        require(!jurors.eligibleAt(alice, 2, gainAt - 1), "5 is below 10");
        // the new record halves from its own start, not from the gain
        require(jurors.eligibleAt(alice, 2, gainAt + HALF_LIFE - 3 days - 1), "15 still, a second before its halving");
        require(!jurors.eligibleAt(alice, 2, gainAt + HALF_LIFE - 3 days), "7 at the halving");
        require(jurors.eligibleAt(alice, 1, gainAt + HALF_LIFE - 3 days), "7 meets 5");
        require(!jurors.eligibleAt(alice, 1, gainAt + 2 * HALF_LIFE - 3 days), "3 is below 5");
        eq(registry.creditOf(alice, Role.JUROR), 15);
    }

    function test_aRecordWrittenWhileUnstakedIsHonouredAfterStaking() public {
        uint256 t = clock.now_();
        _earn(alice, 10); // no stake yet: the record is kept, the mask has nothing to keep
        eq(jurors.eligibleStakeAt(1, t), 0);
        vm.warp(t + HALF_LIFE / 2);
        stakeAs(alice, 100e18);
        uint256 staked = clock.now_();
        vm.warp(staked + 1);
        require(jurors.eligibleAt(alice, 2, staked), "10 meets 10, from a record older than the stake");
        eq(jurors.eligibleStakeAt(2, staked), 100e18);
        // a record that decayed before the stake is not honoured past its decay, and the stake's mask is computed from it
        _earn(bob, 10);
        uint256 earned = clock.now_();
        vm.warp(earned + 2 * HALF_LIFE);
        stakeAs(bob, 100e18);
        require(!jurors.eligibleAt(bob, 1, clock.now_()), "credit 2");
        require(jurors.eligibleAt(bob, 1, earned), "credit 10 when it was earned");
        vm.warp(clock.now_() + 1);
        // only alice's bit, which went stale as her credit decayed; bob's mask came from his decayed credit when he staked
        eq(jurors.eligibleStakeAt(1, clock.now_() - 1), 100e18);
    }

    function test_syncingAnUnchangedRecordWritesNothingNew() public {
        uint256 t = clock.now_();
        _earn(alice, 10);
        vm.recordLogs();
        jurors.syncEligibility(alice);
        eq(vm.getRecordedLogs().length, 0);
        vm.warp(t + 5);
        jurors.syncEligibility(alice);
        require(jurors.eligibleAt(alice, 2, t), "the record is where it was");
        require(jurors.eligibleAt(alice, 2, t + 5), "and still in force");
    }

    function test_syncIgnoresAJurorWithNoStake() public {
        registry.setCredit(alice, 10);
        jurors.syncEligibility(alice);
        vm.warp(clock.now_() + 1);
        eq(jurors.eligibleStakeAt(1, clock.now_()), 0);
        stakeAs(alice, 10e18); // stake recomputes the mask
        vm.warp(clock.now_() + 1);
        eq(jurors.eligibleStakeAt(1, clock.now_()), 10e18);
    }

    function test_stakeChangesMoveTheLevelTotals() public {
        uint256 t = clock.now_();
        _earn(alice, 10);
        _earn(bob, 5);
        stakeAs(alice, 100e18);
        stakeAs(bob, 60e18);
        vm.warp(t + 10);
        stakeAs(alice, 50e18); // more stake
        vm.warp(t + 20);
        vm.prank(alice);
        jurors.requestUnstake(30e18);
        vm.warp(t + 30);
        vm.prank(resolution);
        jurors.slash(bob, 10e18, address(jurors));
        vm.warp(t + 40);
        eq(jurors.eligibleStakeAt(1, t + 5), 160e18);
        eq(jurors.eligibleStakeAt(1, t + 15), 210e18);
        eq(jurors.eligibleStakeAt(1, t + 25), 180e18);
        eq(jurors.eligibleStakeAt(1, t + 35), 170e18);
        eq(jurors.eligibleStakeAt(2, t + 35), 120e18); // only alice meets 10
        eq(jurors.eligibleStakeAt(3, t + 35), 0);
        eq(jurors.totalStakeAt(t + 35), 170e18);
    }

    function test_levelTotalsFollowTheMaskWhenCreditFalls() public {
        uint256 t = clock.now_();
        _earn(alice, 25);
        stakeAs(alice, 100e18);
        vm.warp(t + 1);
        eq(jurors.eligibleStakeAt(3, t), 100e18);
        _earn(alice, 7);
        vm.warp(t + 2);
        eq(jurors.eligibleStakeAt(3, t + 1), 0);
        eq(jurors.eligibleStakeAt(2, t + 1), 0);
        eq(jurors.eligibleStakeAt(1, t + 1), 100e18);
        require(jurors.eligibleAt(alice, 3, t), "the credit before the loss is kept");
        require(!jurors.eligibleAt(alice, 3, t + 1), "and the loss counts from when it was written");
        // a later stake keeps the synced mask and moves only the levels it still holds
        stakeAs(alice, 10e18);
        vm.warp(t + 3);
        eq(jurors.eligibleStakeAt(1, t + 2), 110e18);
        eq(jurors.eligibleStakeAt(2, t + 2), 0);
    }

    function test_eligibilityEmitsAMaskChange() public {
        _earn(alice, 10);
        vm.expectEmit(true, false, false, true);
        emit BlinkJurors.EligibilityChanged(alice, 6); // levels 1 and 2
        stakeAs(alice, 10e18);
    }
}
