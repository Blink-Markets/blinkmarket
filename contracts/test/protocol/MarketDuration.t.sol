// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolScenario} from "./Lifecycle.t.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {Role, MarketState, Outcome} from "../../src/protocol/BlinkTypes.sol";

// Market duration bound and the schedule shift after a rejected creation challenge (issue #61).
contract MarketDurationTest is ProtocolScenario {
    function _createShort() internal returns (uint256 id) {
        uint64 now_ = token.clock();
        vm.prank(creator);
        id = markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256("short"), "x://", false,
            now_ + 3 hours, now_ + 4 hours, now_ + 2 days, 100));
    }

    // Challenges the creation and settles a round that rejects the challenge; finalizing is up to the caller.
    function _challengeRejected(uint256 id) internal returns (uint256 dispute) {
        vm.prank(challenger); dispute = resolution.challengeCreation(id, 0, EVIDENCE);
        _round(dispute, 0, 0);
    }

    function test_poc_farFutureMarketFreezesCapacityAndJurorStake() public {
        uint64 max = type(uint64).max;
        vm.expectRevert(BlinkMarkets.InvalidSchedule.selector);
        vm.prank(creator);
        markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256("forever"), "x://", false,
            max - 2_000_000, max - 1_000_000, max, 250));
        // Nothing was locked: capacity and juror stake stay free.
        eq(markets.openPayoutTotal(), 0);
        uint64 now_ = token.clock();
        vm.prank(creator);
        markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256("other"), "x://", false,
            now_ + 1 days, now_ + 2 days, now_ + 4 days, 1));
        vm.prank(j1); jurors.requestUnstake(1e18);
    }

    function test_poc_rejectedCreationChallengeKeepsShortMarketUsable() public {
        uint256 id = _createShort();
        uint256 dispute = _challengeRejected(id);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.appealEnd + 2 hours);
        resolution.finalizeDispute(dispute);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.OPEN));
        require(m.openAt < m.closeAt, "still tradable");
        vm.warp(m.closeAt);
        vm.prank(proposer); resolution.propose(id, Outcome.YES, EVIDENCE, "x://");
    }

    function test_rejectedChallengeShiftsScheduleByLostTradingTime() public {
        uint256 id = _createShort();
        IBlinkMarkets.Market memory before_ = markets.getMarket(id);
        uint256 dispute = _challengeRejected(id);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.appealEnd + 2 hours);
        uint64 late = uint64(block.timestamp) - before_.openAt;
        resolution.finalizeDispute(dispute);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(m.openAt, block.timestamp);
        eq(m.closeAt, before_.closeAt + late);
        eq(m.proposalDeadline, before_.proposalDeadline + late);
        eq(m.hardDeadline, before_.hardDeadline + late);
        eq(m.createdAt, before_.createdAt);
    }

    function test_rejectedChallengeBeforeOpenAtChangesNothing() public {
        uint256 id = _createShort();
        IBlinkMarkets.Market memory before_ = markets.getMarket(id);
        vm.prank(challenger); resolution.challengeCreation(id, 0, EVIDENCE);
        // Rule on the market directly while it is still inside its creation window.
        vm.prank(address(resolution));
        markets.resolveCreation(id, false, address(0));
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(m.openAt, before_.openAt);
        eq(m.closeAt, before_.closeAt);
        eq(m.proposalDeadline, before_.proposalDeadline);
        eq(m.hardDeadline, before_.hardDeadline);
        eq(uint256(m.state), uint256(MarketState.OPEN));
    }

    // A market created at the class limit cannot absorb any shift: the rejected challenge cancels it.
    function test_rejectedChallengePastTheBoundCancelsWithoutCreditLoss() public {
        uint64 now_ = token.clock();
        uint64 limit = p.maxMarketDuration[0];
        vm.prank(creator);
        uint256 id = markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256("long"), "x://", false,
            now_ + 3 hours, now_ + 4 hours, now_ + limit, 100));
        uint256 creditBefore = registry.creditOf(creator, Role.CREATOR);
        uint256 creatorBalance = busd.balanceOf(creator);
        uint256 challengerBalance = busd.balanceOf(challenger);
        uint256 bond = markets.getMarket(id).creationBond;
        uint256 marketsBefore = busd.balanceOf(address(markets));
        uint256 dispute = _challengeRejected(id);
        uint256 challengerBond = challengerBalance - busd.balanceOf(challenger);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.appealEnd);
        resolution.finalizeDispute(dispute);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.CANCELLED));
        eq(m.creationBond, 0);
        eq(markets.openPayoutTotal(), 0);
        eq(markets.openPayoutByCreator(creator), 0);
        // The creator gets the creation bond back plus the challenger's bond net of the juror cut.
        uint256 cut = challengerBond * p.jurorBondCutBps / 10_000;
        eq(busd.balanceOf(creator), creatorBalance + bond + challengerBond - cut);
        eq(busd.balanceOf(address(markets)), marketsBefore - bond);
        require(registry.creditOf(creator, Role.CREATOR) >= creditBefore, "creator credit lost");
        // The role is unlocked again, so the creator can start leaving.
        vm.prank(creator); registry.requestRoleExit(Role.CREATOR);
    }

    function test_openRefusedFromHardDeadline() public {
        uint256 id = _createShort();
        uint256 id2 = _createShort2();
        uint64 hard = markets.getMarket(id).hardDeadline;
        vm.warp(hard - 1);
        vm.prank(keeper); markets.open(id);
        vm.warp(hard);
        vm.expectRevert(BlinkMarkets.MarketExpired.selector);
        vm.prank(keeper); markets.open(id2);
        vm.warp(hard + 1 days);
        vm.expectRevert(BlinkMarkets.MarketExpired.selector);
        vm.prank(keeper); markets.open(id2);
    }

    function _createShort2() internal returns (uint256 id) {
        uint64 now_ = token.clock();
        vm.prank(creator);
        id = markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256("short2"), "x://", false,
            now_ + 3 hours, now_ + 4 hours, now_ + 2 days, 100));
    }
}
