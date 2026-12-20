// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ONE} from "./ProtocolBase.sol";
import {ProtocolScenario} from "./Lifecycle.t.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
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
        markets.resolveCreation(id, false, address(0), keeper);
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
        // The rejected challenge counts as a win for the creator and the cancel costs none: the credit gain is
        // maxPayout / creditUnitMicros, capped at creditGainCap, with no loss on top.
        uint256 gain = uint256(100) * ONE / p.creditUnitMicros;
        if (gain > p.creditGainCap) gain = p.creditGainCap;
        eq(gain, 1);
        eq(registry.creditOf(creator, Role.CREATOR), creditBefore + gain);
        // The role is unlocked again, so the creator can start leaving.
        vm.prank(creator); registry.requestRoleExit(Role.CREATOR);
    }

    // A market created `slack` seconds below the class limit, challenged and ruled on `slack` seconds after it was
    // meant to open, so the shift is exactly `slack`. Returns the market and the dispute (not yet finalized).
    function _createWithSlack(uint64 slack, bytes32 spec) internal returns (uint256 id, uint256 dispute, uint64 ruleAt) {
        uint64 now_ = token.clock();
        uint64 limit = p.maxMarketDuration[0];
        vm.prank(creator);
        id = markets.createMarket(IBlinkMarkets.CreateArgs(templateId, spec, "x://", false,
            now_ + 3 hours, now_ + 4 hours, now_ + limit - slack, 100));
        dispute = _challengeRejected(id);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        ruleAt = markets.getMarket(id).openAt + slack;
        require(slack == 0 || ruleAt >= r.appealEnd, "slack too short to rule");
    }

    // A shift that lands exactly on createdAt + maxMarketDuration is within the bound: the market stays OPEN.
    function test_shiftLandingOnTheBoundStaysOpen() public {
        uint64 slack = 1 days;
        (uint256 id, uint256 dispute, uint64 ruleAt) = _createWithSlack(slack, keccak256("exact"));
        IBlinkMarkets.Market memory before_ = markets.getMarket(id);
        vm.warp(ruleAt);
        resolution.finalizeDispute(dispute);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.OPEN));
        eq(m.openAt, ruleAt);
        eq(m.hardDeadline, before_.hardDeadline + slack);
        eq(m.hardDeadline, uint256(m.createdAt) + p.maxMarketDuration[0]);
        eq(m.closeAt, before_.closeAt + slack);
        eq(m.creationBond, before_.creationBond);
    }

    // One second less slack and the same ruling would pass the bound by a second: the market is cancelled.
    function test_shiftOneSecondPastTheBoundCancels() public {
        uint64 slack = 1 days - 1;
        (uint256 id, uint256 dispute, uint64 ruleAt) = _createWithSlack(slack, keccak256("over"));
        // The ruling comes one second later than the slack allows.
        vm.warp(ruleAt + 1);
        resolution.finalizeDispute(dispute);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.CANCELLED));
        eq(m.creationBond, 0);
        eq(markets.openPayoutTotal(), 0);
    }

    // A rejected creation ruling reached through finalizeTimeout, on a market with no slack below the bound: the ruling
    // cancels the market with no credit loss, so there is nothing left to end INVALID and finalizeTimeout completes
    // without touching it again (it must not revert, or the dispute's bonds could never be released after the deadline).
    function test_timeoutOnARejectedCreationChallengeWithoutSlackCancels() public {
        (uint256 id, uint256 dispute,) = _createWithSlack(0, keccak256("timeout-cancel"));
        uint256 creditBefore = registry.creditOf(creator, Role.CREATOR);
        uint256 bond = markets.getMarket(id).creationBond;
        uint256 creatorBalance = busd.balanceOf(creator);
        vm.warp(markets.getMarket(id).hardDeadline);
        resolution.finalizeTimeout(id);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.CANCELLED));
        eq(m.creationBond, 0);
        eq(markets.openPayoutTotal(), 0);
        eq(markets.openPayoutByCreator(creator), 0);
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        require(d.settled, "dispute settled");
        require(busd.balanceOf(creator) > creatorBalance + bond, "creation bond and the challenger's bond came back");
        // The ruling's win for the creator stands and the cancel costs no credit.
        require(registry.creditOf(creator, Role.CREATOR) >= creditBefore, "creator credit lost");
        // The role is unlocked again, so the creator can start leaving.
        vm.prank(creator); registry.requestRoleExit(Role.CREATOR);
    }

    // With slack, the same ruling through finalizeTimeout gives the market its trading time back, exactly as
    // finalizeDispute would: the market is open on the shifted schedule, the creator keeps the credit of the win, and
    // the normal flow ends the market.
    function test_timeoutOnARejectedCreationChallengeWithSlackReopensTheMarket() public {
        uint256 id = _createShort();
        uint256 dispute = _challengeRejected(id);
        uint256 creditBefore = registry.creditOf(creator, Role.CREATOR);
        IBlinkMarkets.Market memory before_ = markets.getMarket(id);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        require(r.appealEnd < before_.hardDeadline, "ruling before the deadline");
        vm.warp(before_.hardDeadline);
        uint64 lost = before_.hardDeadline - before_.openAt;
        resolution.finalizeTimeout(id);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.OPEN));
        eq(m.openAt, block.timestamp);
        eq(m.closeAt, before_.closeAt + lost);
        eq(m.proposalDeadline, before_.proposalDeadline + lost);
        eq(m.hardDeadline, before_.hardDeadline + lost);
        eq(m.creationBond, before_.creationBond);
        eq(markets.openPayoutTotal(), 100 * ONE); // the market still holds its capacity
        // The win's gain, maxPayout / creditUnitMicros, and no INVALID loss on top.
        eq(registry.creditOf(creator, Role.CREATOR), creditBefore + uint256(100) * ONE / p.creditUnitMicros);
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        require(d.settled && !d.timedOut, "the dispute ended on its ruling");
        // The timeout waits for the shifted hard deadline, and a proposal decides the market before it.
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector);
        resolution.finalizeTimeout(id);
        _unchallenged(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
    }

    // A market reopened that way and then abandoned still ends: at the shifted hard deadline it times out INVALID.
    function test_aMarketReopenedByATimeoutTimesOutAtItsShiftedDeadline() public {
        uint256 id = _createShort();
        _challengeRejected(id);
        vm.warp(markets.getMarket(id).hardDeadline);
        resolution.finalizeTimeout(id);
        vm.warp(markets.getMarket(id).hardDeadline);
        resolution.finalizeTimeout(id);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.INVALID));
        eq(markets.openPayoutTotal(), 0);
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
