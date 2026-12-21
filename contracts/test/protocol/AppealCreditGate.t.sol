// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolBase, ONE} from "./ProtocolBase.sol";
import {ProtocolScenario} from "./Lifecycle.t.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {Role, MarketState, Outcome, Params} from "../../src/protocol/BlinkTypes.sol";

// After phase-in, an appeal round whose jurors all have credit 0 must still be votable, and a
// timeout must not forfeit the round-0 winner's bond (live N1 on p2-alpha-1).
contract AppealCreditGateTest is ProtocolScenario {
    function setUp() public override {
        ProtocolBase.setUp();
        Params memory params = defaultParams();
        params.creditUnitMicros = ONE;
        _setupGeneration(params);
    }

    function _traded(uint256 id) internal {
        _fill(id, MAKER_KEY, taker, 0, 1);
    }

    function _proposeNow(uint256 id) internal {
        vm.prank(proposer);
        resolution.propose(id, Outcome.YES, EVIDENCE, "fixture://evidence");
    }

    function _phaseInWithoutJurorCredit() internal returns (uint256 target) {
        uint256 first = _create(5);
        uint256 second = _create(5);
        uint256 third = _create(5);
        target = _create(20);
        _open(first);
        _open(second);
        _open(third);
        _open(target);
        _traded(first);
        _traded(second);
        _traded(third);
        _traded(target);
        vm.warp(markets.getMarket(first).closeAt);
        _proposeNow(first);
        _proposeNow(second);
        _proposeNow(third);
        vm.warp(token.clock() + p.resultChallengeWindow[0]);
        resolution.finalizeUnchallenged(first);
        resolution.finalizeUnchallenged(second);
        resolution.finalizeUnchallenged(third);
        eq(markets.finalizedCount(), p.phaseInFinalizedMarkets);
        eq(registry.creditOf(j1, Role.JUROR), 0);
        eq(registry.creditOf(j2, Role.JUROR), 0);
        vm.prank(challenger);
        registry.addRoleStake(Role.CHALLENGER, 10 * ONE);
    }

    function _overturnedAppeal(uint256 id) internal returns (uint256 dispute) {
        _proposeNow(id);
        vm.prank(challenger);
        dispute = resolution.challengeResult(id, Outcome.NO, EVIDENCE);
        _round(dispute, 1, 1);
        vm.prank(proposer);
        resolution.appeal(dispute, uint8(Outcome.YES));
    }

    function test_appealRoundAdmitsUncreditedJurorsWhenNobodyMeetsTheThreshold() public {
        uint256 id = _phaseInWithoutJurorCredit();
        uint256 dispute = _overturnedAppeal(id);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 1);
        eq(r.creditThreshold, 0);
        eq(jurors.eligibleStakeAt(1, r.snapshotAt), 0);
        _commit(dispute, j1, 0);
        _commit(dispute, j2, 0);
        vm.warp(r.commitEnd);
        vm.prank(j1);
        resolution.revealVote(dispute, 0, EVIDENCE);
        vm.prank(j2);
        resolution.revealVote(dispute, 0, EVIDENCE);
        vm.warp(r.revealEnd);
        resolution.settleRound(dispute);
        (, IBlinkResolution.Round memory settled) = resolution.getDispute(dispute);
        require(settled.settled && !settled.restarted, "the ungated appeal decides");
        eq(settled.leadingChoice, 0);
    }

    function test_timeoutAfterAnUnvotedAppealKeepsTheRoundZeroOverturnAndPaysTheChallenger() public {
        uint256 id = _phaseInWithoutJurorCredit();
        uint256 dispute = _overturnedAppeal(id);
        uint256 challengerBefore = busd.balanceOf(challenger);
        for (uint256 i; i < 12; ++i) {
            (IBlinkResolution.Dispute memory d, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
            if (d.settled || r.settled) break;
            vm.warp(r.revealEnd);
            try resolution.settleRound(dispute) {} catch {
                break;
            }
        }
        vm.warp(markets.getMarket(id).hardDeadline);
        resolution.finalizeTimeout(id);
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.FINAL));
        eq(uint256(m.finalOutcome), uint256(Outcome.NO));
        require(busd.balanceOf(challenger) > challengerBefore, "the round-0 winner keeps the challenge bonds");
    }
}
