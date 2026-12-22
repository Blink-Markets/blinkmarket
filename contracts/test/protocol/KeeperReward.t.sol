// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Vm, MICRO} from "./ProtocolBase.sol";
import {ProtocolScenario} from "./Lifecycle.t.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Params, MarketState, Outcome} from "../../src/protocol/BlinkTypes.sol";

// The creator escrows `keeperReward` at creation. The call that finalizes or cancels the market is paid it, once.
contract KeeperRewardTest is ProtocolScenario {
    event KeeperRewarded(uint256 indexed marketId, address indexed keeper, uint256 amount);

    uint256 internal constant REWARD = 100_000 * MICRO;

    function _params() internal pure virtual override returns (Params memory q) {
        q = defaultParams();
        q.keeperReward = REWARD;
    }

    function _newOpenMarket() internal returns (uint256 id) {
        id = _create(100);
        _open(id);
    }

    function test_creationPullsTheRewardNextToTheBond() public {
        uint256 creatorBefore = shares.balanceOf(creator);
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _create(100);
        uint256 bond = markets.getMarket(id).creationBond;
        eq(creatorBefore - shares.balanceOf(creator), bond + REWARD);
        eq(shares.balanceOf(address(markets)) - marketsBefore, bond + REWARD);
    }

    function test_unchallengedProposalFinalizesAfterTheHardDeadlineAndPaysTheKeeperOnce() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 creatorBefore = shares.balanceOf(creator);
        uint256 id = _newOpenMarket();
        _propose(id);
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.expectEmit(true, true, false, true);
        emit KeeperRewarded(id, keeper, REWARD);
        vm.prank(keeper); resolution.finalizeUnchallenged(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(creatorBefore - shares.balanceOf(creator), REWARD); // the creator got its bond back, not the reward
        eq(shares.balanceOf(address(markets)), marketsBefore);
        // A second call earns nothing: the market already ended.
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeUnchallenged(id);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_timeoutAppliesAnUnchallengedProposalAndPaysTheKeeperOnce() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _newOpenMarket();
        _propose(id);
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_timeoutWithoutAProposalEndsInvalidAndPaysTheKeeper() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _newOpenMarket();
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.INVALID));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
    }

    function test_finalizeDisputePaysTheKeeperAndSettleRoundDoesNot() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _create(100);
        uint256 dispute = _resultDispute(id);
        uint256 keeperBefore = shares.balanceOf(keeper);
        _round(dispute, 0, 0); // includes settleRound, called by the keeper
        eq(shares.balanceOf(keeper), keeperBefore);
        _finalize(dispute);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeDispute(dispute);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_timeoutOfADisputedMarketPaysTheKeeperOnce() public {
        uint256 id = _create(100);
        _resultDispute(id);
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_upheldCreationChallengeCancelsAndPaysTheKeeper() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _create(100);
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        uint256 keeperBefore = shares.balanceOf(keeper);
        _round(dispute, 1, 1);
        _finalize(dispute);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.CANCELLED));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
    }

    function test_timeoutOnADecidedUpheldCreationRoundCancelsAndPaysTheKeeperOnce() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _create(100);
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        _round(dispute, 1, 1);
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.expectEmit(true, true, false, true);
        emit KeeperRewarded(id, keeper, REWARD);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.CANCELLED));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_timeoutThatReopensAMarketKeepsTheEscrowForTheCallThatEndsIt() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        uint256 id = _create(100);
        uint256 bond = markets.getMarket(id).creationBond;
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        _round(dispute, 0, 0);
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.OPEN));
        eq(shares.balanceOf(keeper), keeperBefore); // reopening ends nothing
        eq(shares.balanceOf(address(markets)), marketsBefore + bond + REWARD);
        vm.warp(markets.getMarket(id).hardDeadline);
        vm.expectEmit(true, true, false, true);
        emit KeeperRewarded(id, keeper, REWARD);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.INVALID));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_createMarketRevertsWhenOnlyTheBondIsApproved() public {
        uint256 bond = markets.getMarket(_create(100)).creationBond;
        vm.prank(creator); shares.approve(address(markets), bond);
        uint64 now_ = token.clock();
        IBlinkMarkets.CreateArgs memory args = IBlinkMarkets.CreateArgs(templateId, keccak256("bond only"),
            "fixture://spec", false, now_ + 1 days, now_ + 2 days, now_ + 4 days, 100);
        vm.expectRevert();
        vm.prank(creator); markets.createMarket(args);
        vm.prank(creator); shares.approve(address(markets), bond + REWARD);
        _create(100);
    }

    function test_anUpheldCreationChallengeReadsTheParamsOnce() public {
        uint256 id = _create(100);
        vm.prank(address(resolution)); markets.markCreationChallenged(id);
        // The juror cut and the keeper reward come from one read of the registry's params.
        vm.expectCall(address(registry), abi.encodeWithSignature("params()"), 1);
        vm.prank(address(resolution)); markets.resolveCreation(id, true, challenger, keeper);
    }

    function test_rejectedCreationChallengeKeepsTheEscrowForTheCallThatEndsTheMarket() public {
        uint256 id = _create(100);
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        uint256 keeperBefore = shares.balanceOf(keeper);
        _round(dispute, 0, 0);
        _finalize(dispute);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.OPEN));
        eq(shares.balanceOf(keeper), keeperBefore); // reopening ends nothing
        _unchallenged(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    // A rejected challenge whose shift would pass the duration bound ends the market (issue #61), so the call that
    // does it takes the escrow: no later call could.
    function _createAtTheBoundAndRejectTheChallenge() internal returns (uint256 id, uint256 dispute) {
        uint64 now_ = token.clock();
        vm.prank(creator);
        id = markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256("at the bound"), "fixture://spec",
            false, now_ + 3 hours, now_ + 4 hours, now_ + p.maxMarketDuration[0], 100));
        vm.prank(challenger); dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        _round(dispute, 0, 0);
    }

    function test_rejectedCreationChallengeWithNoRoomToShiftCancelsAndPaysTheKeeperOnce() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        (uint256 id, uint256 dispute) = _createAtTheBoundAndRejectTheChallenge();
        uint256 keeperBefore = shares.balanceOf(keeper);
        _finalize(dispute);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.CANCELLED));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore); // nothing stays behind
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeDispute(dispute);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_timeoutOnARejectedCreationChallengeWithNoRoomToShiftPaysTheKeeperOnce() public {
        uint256 marketsBefore = shares.balanceOf(address(markets));
        (uint256 id,) = _createAtTheBoundAndRejectTheChallenge();
        vm.warp(markets.getMarket(id).hardDeadline);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.expectEmit(true, true, false, true);
        emit KeeperRewarded(id, keeper, REWARD);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.CANCELLED));
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
        eq(shares.balanceOf(address(markets)), marketsBefore);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(shares.balanceOf(keeper) - keeperBefore, REWARD);
    }

    function test_openStaysUnpaid() public {
        uint256 id = _create(100);
        uint256 keeperBefore = shares.balanceOf(keeper);
        _open(id);
        eq(shares.balanceOf(keeper), keeperBefore);
    }
}

// keeperReward 0 (the default): nothing is pulled, nothing is paid, and no event is emitted.
contract KeeperRewardZeroTest is ProtocolScenario {
    function test_zeroRewardMovesNothing() public {
        uint256 creatorBefore = shares.balanceOf(creator);
        uint256 id = _create(100);
        uint256 bond = markets.getMarket(id).creationBond;
        eq(creatorBefore - shares.balanceOf(creator), bond);
        _open(id);
        uint256 keeperBefore = shares.balanceOf(keeper);
        vm.recordLogs();
        _unchallenged(id);
        eq(shares.balanceOf(keeper), keeperBefore);
        eq(shares.balanceOf(creator), creatorBefore);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 topic = keccak256("KeeperRewarded(uint256,address,uint256)");
        for (uint256 i; i < logs.length; ++i) require(logs[i].topics[0] != topic, "no reward event");
    }
}
