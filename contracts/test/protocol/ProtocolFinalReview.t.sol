// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolBase, Vm, ONE} from "./ProtocolBase.sol";
import {ProtocolScenario} from "./Lifecycle.t.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {Role, MarketState, Outcome, Params} from "../../src/protocol/BlinkTypes.sol";

contract ProtocolFinalReviewTest is ProtocolScenario {
    function setUp() public override {
        ProtocolBase.setUp();
        Params memory params = defaultParams();
        params.creditUnit = ONE;
        _setupGeneration(params);
    }

    function _minimumArgs() internal view returns (IBlinkMarkets.CreateArgs memory a) {
        uint64 now_ = clock.now_();
        a = IBlinkMarkets.CreateArgs(templateId, EVIDENCE, "fixture://minimum", false,
            now_ + 1 days, now_ + 1 days + 1, 0, 100);
        a.hardDeadline = a.proposalDeadline + p.resultChallengeWindow[0]
            + uint64(p.maxRounds) * (p.commitSeconds + p.revealSeconds + p.appealSeconds) + 1;
    }

    function test_shortArbitrationSchedulesRevert() public {
        IBlinkMarkets.CreateArgs memory a = _minimumArgs();
        uint64 validDeadline = a.hardDeadline;
        a.hardDeadline = a.proposalDeadline + 3601;
        vm.expectRevert(BlinkMarkets.InvalidSchedule.selector);
        vm.prank(creator); markets.createMarket(a);
        a.hardDeadline = validDeadline - 1;
        vm.expectRevert(BlinkMarkets.InvalidSchedule.selector);
        vm.prank(creator); markets.createMarket(a);
        a.hardDeadline = validDeadline;
        vm.prank(creator); markets.createMarket(a);
    }

    function test_latestProposalChallengeAndEveryAppealFinishBeforeDeadline() public {
        IBlinkMarkets.CreateArgs memory a = _minimumArgs();
        vm.prank(creator); uint256 id = markets.createMarket(a);
        _open(id);
        _fill(id, MAKER_KEY, taker, 1, 10); // cheap NO position cannot obtain an INVALID half payout
        vm.warp(a.proposalDeadline - 1);
        vm.prank(proposer); resolution.propose(id, Outcome.YES, EVIDENCE, "fixture://evidence");
        vm.warp(uint256(a.proposalDeadline) + p.resultChallengeWindow[0] - 2);
        vm.prank(challenger); uint256 dispute = resolution.challengeResult(id, Outcome.NO, EVIDENCE);
        for (uint256 level; level < p.maxRounds; ++level) {
            _round(dispute, 0, 0);
            (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
            eq(r.appealEnd, r.revealEnd + p.appealSeconds);
            if (level + 1 < p.maxRounds) {
                vm.warp(r.appealEnd - 1);
                vm.prank(challenger); resolution.appeal(dispute, uint8(Outcome.NO));
            }
        }
        _finalize(dispute);
        require(clock.now_() < a.hardDeadline, "honest arbitration ran out of time");
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
        uint256 before = shares.balanceOf(taker);
        vm.prank(taker); markets.redeem(id);
        eq(shares.balanceOf(taker), before); // no 5 share INVALID payout to the losing side
    }

    function test_lateSettlementDoesNotExtendAppealWindow() public {
        uint256 id = _create(100); uint256 dispute = _resultDispute(id);
        _commit(dispute, j1, 0);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.commitEnd); vm.prank(j1); resolution.revealVote(dispute, 0, EVIDENCE);
        vm.warp(r.revealEnd + p.appealSeconds + 1);
        resolution.settleRound(dispute);
        (, IBlinkResolution.Round memory settled) = resolution.getDispute(dispute);
        eq(settled.appealEnd, r.revealEnd + p.appealSeconds);
        resolution.finalizeDispute(dispute);
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
    }

    function test_unfinishableAppealRevertsAndPriorResultStands() public {
        uint256 id = _create(100); uint256 dispute = _resultDispute(id);
        uint256 deadline = markets.getMarket(id).hardDeadline;
        // A delayed restart consumes the otherwise sufficient initial arbitration budget.
        vm.warp(deadline - 2 * (p.commitSeconds + p.revealSeconds));
        resolution.settleRound(dispute);
        _round(dispute, 0, 0);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector);
        vm.prank(challenger); resolution.appeal(dispute, uint8(Outcome.NO));
        vm.warp(clock.now_() + 1);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector);
        vm.prank(challenger); resolution.appeal(dispute, uint8(Outcome.NO));
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        eq(d.currentRound, 1); eq(d.appealRound, 0);
        _finalize(dispute);
        eq(clock.now_(), deadline - p.appealSeconds);
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
    }

    function test_overturnedRoundSettlesTokensAgainstFinalChoice() public {
        uint256 id = _create(100); uint256 dispute = _resultDispute(id);
        uint256 before1 = stakeToken.balanceOf(j1);
        uint256 before2 = stakeToken.balanceOf(j2);
        _round(dispute, 1, 0); // NO majority, honest YES minority
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.settleVote(dispute, 0, j2);
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.settleVote(dispute, 0, j1);
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.settleVote(dispute, 0, j2);
        eq(jurors.openVotes(j1), 1); eq(jurors.openVotes(j2), 1);
        eq(jurors.slashableStake(j1), 510e18); eq(jurors.slashableStake(j2), 490e18);
        _round(dispute, 0, 0); _finalize(dispute);
        vm.expectRevert(BlinkResolution.LosersPending.selector); resolution.settleVote(dispute, 0, j2);
        resolution.settleVote(dispute, 0, j1);
        uint256 slash = uint256(510e18) * p.incoherentSlashBps / 10000;
        eq(stakeToken.balanceOf(j1), before1);
        eq(jurors.slashableStake(j1), 510e18 - slash);
        eq(jurors.openVotes(j1), 1); // appeal vote still locked
        resolution.settleVote(dispute, 0, j2);
        eq(stakeToken.balanceOf(j2), before2 + slash);
        eq(jurors.slashableStake(j2), 490e18);
        eq(jurors.openVotes(j2), 1);
        eq(registry.creditOf(j1, Role.JUROR), 0); eq(registry.creditOf(j2, Role.JUROR), 0);
        resolution.settleVote(dispute, 1, j1); resolution.settleVote(dispute, 1, j2);
        eq(jurors.openVotes(j1), 0); eq(jurors.openVotes(j2), 0);
        eq(stakeToken.balanceOf(j1), before1); eq(stakeToken.balanceOf(j2), before2 + slash);
        eq(jurors.slashableStake(j1), 510e18 - slash); eq(jurors.slashableStake(j2), 490e18);
        eq(jurors.undistributedSlashed(), 0);
    }

    function test_roundWithNoFinalChoiceVotersRetainsPool() public {
        uint256 id = _create(100); uint256 dispute = _resultDispute(id);
        _round(dispute, 1, 1);
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        _round(dispute, 0, 0); _finalize(dispute);
        resolution.settleVote(dispute, 0, j1); resolution.settleVote(dispute, 0, j2);
        eq(jurors.undistributedSlashed(), 50e18);
        resolution.settleVote(dispute, 1, j1); resolution.settleVote(dispute, 1, j2);
        eq(jurors.undistributedSlashed(), 50e18);
        eq(jurors.openVotes(j1) + jurors.openVotes(j2), 0);
    }

    function _traded(uint256 id) internal { _fill(id, MAKER_KEY, taker, 0, 1); }

    function _proposeNow(uint256 id) internal {
        vm.prank(proposer); resolution.propose(id, Outcome.YES, EVIDENCE, "fixture://evidence");
    }

    function test_phaseInCrossingDuringAppealKeepsFrozenGate() public {
        uint256 first = _create(5); uint256 second = _create(1); uint256 third = _create(1);
        uint256 target = _create(20); uint256 later = _create(20);
        _open(first); _open(second); _open(third); _open(target); _open(later);
        _traded(first); _traded(second); _traded(third); // only markets that others traded in count toward phase-in
        vm.warp(markets.getMarket(first).closeAt);
        _proposeNow(first); _proposeNow(second); _proposeNow(third);
        // j1 earns credit 5 on a disputed market, so the credited stake (510 of 1000) keeps a later round's gate.
        vm.prank(challenger); uint256 firstDispute = resolution.challengeResult(first, Outcome.NO, EVIDENCE);
        _round(firstDispute, 0, 0); _finalize(firstDispute);
        resolution.settleVote(firstDispute, 0, j1);
        vm.prank(challenger); registry.addRoleStake(Role.CHALLENGER, 10 * ONE);
        vm.warp(clock.now_() + p.resultChallengeWindow[0]);
        resolution.finalizeUnchallenged(second);
        eq(markets.finalizedCount(), 2);
        _proposeNow(target);
        vm.prank(challenger); uint256 dispute = resolution.challengeResult(target, Outcome.NO, EVIDENCE);
        _round(dispute, 1, 1);
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        _commit(dispute, j1, 0);
        resolution.finalizeUnchallenged(third);
        eq(markets.finalizedCount(), 3); eq(registry.creditOf(j2, Role.JUROR), 0);
        _commit(dispute, j2, 0); // still admitted after another market crosses phase-in
        _proposeNow(later);
        vm.prank(challenger); uint256 nextDispute = resolution.challengeResult(later, Outcome.NO, EVIDENCE);
        _round(nextDispute, 1, 1);
        vm.prank(proposer); resolution.appeal(nextDispute, uint8(Outcome.YES));
        _expectCreditRejection(nextDispute, j2);
    }

    function _expectCreditRejection(uint256 dispute, address who) internal {
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        bytes32 commitment = keccak256(abi.encode(dispute, d.currentRound, who, uint8(0), EVIDENCE));
        vm.expectRevert(BlinkResolution.InsufficientCredit.selector);
        vm.prank(who); resolution.commitVote(dispute, commitment);
    }

    function test_creditEarnedAfterTheSnapshotDoesNotAdmit() public {
        uint256 first = _create(1); uint256 second = _create(1); uint256 creditMarket = _create(5);
        uint256 target = _create(20);
        _open(first); _open(second); _open(creditMarket); _open(target);
        _traded(first); _traded(second); _traded(creditMarket);
        vm.warp(markets.getMarket(first).closeAt);
        _proposeNow(first); _proposeNow(second); _proposeNow(creditMarket);
        vm.prank(challenger); uint256 creditDispute = resolution.challengeResult(creditMarket, Outcome.NO, EVIDENCE);
        _round(creditDispute, 0, 0); _finalize(creditDispute);
        resolution.finalizeUnchallenged(first); resolution.finalizeUnchallenged(second);
        eq(markets.finalizedCount(), 3);
        // j1 earns its credit before the round starts, so the credited stake (510 of 1000) keeps the gate; j2 earns its
        // credit only after the round's snapshot.
        resolution.settleVote(creditDispute, 0, j1);
        vm.prank(challenger); registry.addRoleStake(Role.CHALLENGER, 10 * ONE);
        _proposeNow(target);
        vm.prank(challenger); uint256 dispute = resolution.challengeResult(target, Outcome.NO, EVIDENCE);
        _round(dispute, 1, 1);
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        _expectCreditRejection(dispute, j2);
        resolution.settleVote(creditDispute, 0, j2);
        eq(registry.creditOf(j2, Role.JUROR), p.roundCreditThreshold[1]);
        // The credit meets the threshold now, but j2 was not eligible at the round's snapshot, so it is not in the quorum's
        // base either: admission and quorum count the same jurors.
        _expectCreditRejection(dispute, j2);
    }

    // Phase-in is reached by four finalized markets, two of them credit markets that j1 and j2 voted in: j2 settles the
    // first at once, so it earns credit 5 (the level-1 threshold) and then `halfLives` half-lives pass before the next round starts; it settles the
    // second only after the next level-1 round has opened, so a later gain reaches it while that round is open.
    // Nothing syncs j2's eligibility in between: its credit decays with its bit still set.
    function _decayedBeforeTheSnapshot(uint256 halfLives)
        internal returns (uint256 dispute, uint256 laterCreditDispute)
    {
        uint256 first = _create(1); uint256 second = _create(1);
        uint256 creditMarket = _create(5); uint256 laterCreditMarket = _create(5);
        _open(first); _open(second); _open(creditMarket); _open(laterCreditMarket);
        _traded(first); _traded(second); _traded(creditMarket); _traded(laterCreditMarket); // only traded markets count toward phase-in
        vm.warp(markets.getMarket(first).closeAt);
        _proposeNow(first); _proposeNow(second); _proposeNow(creditMarket); _proposeNow(laterCreditMarket);
        vm.prank(challenger); uint256 creditDispute = resolution.challengeResult(creditMarket, Outcome.NO, EVIDENCE);
        vm.prank(challenger); laterCreditDispute = resolution.challengeResult(laterCreditMarket, Outcome.NO, EVIDENCE);
        _commit(creditDispute, j1, 0); _commit(creditDispute, j2, 0);
        _commit(laterCreditDispute, j1, 0); _commit(laterCreditDispute, j2, 0);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(creditDispute);
        vm.warp(r.commitEnd);
        vm.prank(j1); resolution.revealVote(creditDispute, 0, EVIDENCE);
        vm.prank(j2); resolution.revealVote(creditDispute, 0, EVIDENCE);
        vm.prank(j1); resolution.revealVote(laterCreditDispute, 0, EVIDENCE);
        vm.prank(j2); resolution.revealVote(laterCreditDispute, 0, EVIDENCE);
        vm.warp(r.revealEnd);
        vm.prank(keeper); resolution.settleRound(creditDispute);
        vm.prank(keeper); resolution.settleRound(laterCreditDispute);
        _finalize(creditDispute); _finalize(laterCreditDispute);
        resolution.finalizeUnchallenged(first); resolution.finalizeUnchallenged(second);
        eq(markets.finalizedCount(), 4);
        resolution.settleVote(creditDispute, 0, j2);
        eq(registry.creditOf(j2, Role.JUROR), p.roundCreditThreshold[1]);
        require(jurors.eligibleAt(j2, 1, clock.now_()), "eligible with credit 5");
        vm.warp(clock.now_() + halfLives * p.creditHalfLife);
        vm.prank(challenger); registry.addRoleStake(Role.CHALLENGER, 20 * ONE); // two lost disputes slashed the role
        uint256 target = _create(20);
        _open(target);
        vm.warp(markets.getMarket(target).closeAt);
        _proposeNow(target);
        vm.prank(challenger); dispute = resolution.challengeResult(target, Outcome.NO, EVIDENCE);
        _round(dispute, 1, 1);
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
    }

    function test_creditThatDecayedBelowTheThresholdBeforeTheSnapshotDoesNotAdmit() public {
        (uint256 dispute, uint256 laterCreditDispute) = _decayedBeforeTheSnapshot(1);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 1); eq(r.creditThreshold, p.roundCreditThreshold[1]);
        eq(registry.creditOf(j2, Role.JUROR), 2); // 5 halved once
        require(!jurors.eligibleAt(j2, 1, r.snapshotAt), "credit 2 at the snapshot is below 5");
        eq(jurors.eligibleStakeAt(1, r.snapshotAt), 490e18); // the quorum base keeps the stale bit: accepted overcount
        // a gain from another dispute after the snapshot lifts the credit over the threshold now, but not at the snapshot
        resolution.settleVote(laterCreditDispute, 0, j2);
        require(registry.creditOf(j2, Role.JUROR) >= p.roundCreditThreshold[1], "the credit meets the threshold now");
        require(clock.now_() > r.snapshotAt && !jurors.eligibleAt(j2, 1, r.snapshotAt), "still not at the snapshot");
        _expectCreditRejection(dispute, j2);
    }

    function test_creditAboveTheThresholdThroughTheSnapshotStillAdmits() public {
        (uint256 dispute,) = _decayedBeforeTheSnapshot(0);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        require(registry.creditOf(j2, Role.JUROR) >= p.roundCreditThreshold[1], "no decay");
        require(jurors.eligibleAt(j2, 1, r.snapshotAt), "eligible at the snapshot");
        _commit(dispute, j2, 0);
    }

    function test_decayAcrossHalfLivesMatchesTheLiveCreditAtEveryStep() public {
        (, uint256 laterCreditDispute) = _decayedBeforeTheSnapshot(0);
        (, uint64 earnedAt) = registry.creditRecord(j2, Role.JUROR);
        for (uint256 step; step < 6; ++step) {
            for (uint8 level = 1; level < 4; ++level) {
                bool live = registry.creditOf(j2, Role.JUROR) >= p.roundCreditThreshold[level];
                require(jurors.eligibleAt(j2, level, clock.now_()) == live, "eligibleAt follows the live credit");
            }
            vm.warp(clock.now_() + p.creditHalfLife / 2 + 1);
        }
        // the credit was 5, then 2, then 1, then 0; a gain after all that writes a new record
        require(!jurors.eligibleAt(j2, 1, clock.now_()), "decayed away");
        resolution.settleVote(laterCreditDispute, 0, j2);
        require(jurors.eligibleAt(j2, 1, clock.now_()), "regained");
        // the history before the gain is unchanged, to the second: 5 until a half-life after it was earned, then 2
        require(jurors.eligibleAt(j2, 1, earnedAt), "eligible when earned");
        require(jurors.eligibleAt(j2, 1, earnedAt + p.creditHalfLife - 1), "not yet halved");
        require(!jurors.eligibleAt(j2, 1, earnedAt + p.creditHalfLife), "halved");
        require(!jurors.eligibleAt(j2, 1, earnedAt + 2 * p.creditHalfLife), "halved twice");
    }

    // A third juror whose stake no credit backs: it makes uncredited stake large next to the credited stake.
    function _stakeWhale(uint256 claims) internal returns (address whale) {
        whale = actor("lifecycle juror 3");
        _identity(whale);
        for (uint256 i = 1; i < claims; ++i) { vm.warp(clock.now_() + 1 days + 1); claimAs(whale); }
        vm.startPrank(whale);
        stakeToken.approve(address(jurors), type(uint256).max);
        jurors.stake(claims * 1_000e18);
        vm.stopPrank();
        vm.warp(clock.now_() + 1);
    }

    // Phase-in is reached, j2 earned credit 5 (the level-1 threshold) at a settlement and j1 has none, then a result
    // dispute is appealed: the returned dispute is at its first round of level 1.
    function _creditedLevelOneRound() internal returns (uint256 dispute) {
        return _creditedLevelOneRound(false);
    }

    // With `bothCredited`, j1 settles its vote in the credit dispute too, so both jurors hold the level-1 credit.
    function _creditedLevelOneRound(bool bothCredited) internal returns (uint256 dispute) {
        uint256 first = _create(1); uint256 second = _create(1); uint256 creditMarket = _create(5);
        uint256 target = _create(20);
        _open(first); _open(second); _open(creditMarket); _open(target);
        _traded(first); _traded(second); _traded(creditMarket); // only markets that others traded in count toward phase-in
        vm.warp(markets.getMarket(first).closeAt);
        _proposeNow(first); _proposeNow(second); _proposeNow(creditMarket);
        vm.prank(challenger); uint256 creditDispute = resolution.challengeResult(creditMarket, Outcome.NO, EVIDENCE);
        _round(creditDispute, 0, 0); _finalize(creditDispute);
        resolution.finalizeUnchallenged(first); resolution.finalizeUnchallenged(second);
        eq(markets.finalizedCount(), 3);
        resolution.settleVote(creditDispute, 0, j2); // the credit reaches the jurors contract at once, with no manual sync
        eq(registry.creditOf(j2, Role.JUROR), p.roundCreditThreshold[1]);
        if (bothCredited) {
            resolution.settleVote(creditDispute, 0, j1);
            eq(registry.creditOf(j1, Role.JUROR), p.roundCreditThreshold[1]);
        }
        vm.prank(challenger); registry.addRoleStake(Role.CHALLENGER, 10 * ONE);
        _proposeNow(target);
        vm.prank(challenger); dispute = resolution.challengeResult(target, Outcome.NO, EVIDENCE);
        _round(dispute, 1, 1);
        vm.recordLogs(); // the appeal's logs are what the gate-lifted tests read
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 1);
    }

    // The index of the first log of the resolution contract with this event signature, or max if it has none.
    function _logIndex(Vm.Log[] memory logs, bytes32 signature) internal view returns (uint256) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(resolution) && logs[i].topics[0] == signature) return i;
        }
        return type(uint256).max;
    }

    function _count(Vm.Log[] memory logs, bytes32 signature) internal view returns (uint256 n) {
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(resolution) && logs[i].topics[0] == signature) ++n;
        }
    }

    bytes32 internal constant GATE_LIFTED = keccak256("CreditGateLifted(uint256,uint256,uint8)");
    bytes32 internal constant APPEALED = keccak256("Appealed(uint256,uint256,uint8,address,uint256,uint8)");
    bytes32 internal constant ROUND_RESTARTED = keccak256("RoundRestarted(uint256,uint256,uint8,uint64)");

    function _commitRevealSettle(uint256 dispute, address who, uint8 choice) internal {
        _commit(dispute, who, choice);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.commitEnd);
        vm.prank(who); resolution.revealVote(dispute, choice, EVIDENCE);
        vm.warp(r.revealEnd);
        vm.prank(keeper); resolution.settleRound(dispute);
    }

    function test_creditedRoundQuorumCountsTheCreditedStake() public {
        _stakeWhale(1); // 1000 uncredited next to j1 510 and j2 490: 2000 in all
        uint256 dispute = _creditedLevelOneRound();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(jurors.eligibleStakeAt(1, r.snapshotAt), 490e18); // only j2, which earned its credit before the snapshot
        require(jurors.eligibleAt(j2, 1, r.snapshotAt) && !jurors.eligibleAt(j1, 1, r.snapshotAt), "eligibility");
        _expectCreditRejection(dispute, j1);
        // 30% of all the stake is 600 and j2 holds 490: that missed the quorum before. 30% of 490 is 147, below the
        // floor, 20% of all the stake (400), which j2 meets.
        _commitRevealSettle(dispute, j2, 0);
        (IBlinkResolution.Dispute memory d, IBlinkResolution.Round memory after_) = resolution.getDispute(dispute);
        eq(d.currentRound, 1); eq(d.appealRound, 1); // not restarted
        require(after_.settled && !after_.restarted && after_.leadingChoice == 0, "decided on the credited stake");
    }

    // A third juror staking an exact amount, with no credit behind it (`_stakeWhale` stakes whole claims).
    function _stakeExactly(uint256 claims, uint256 amount) internal {
        address whale = actor("lifecycle juror 3");
        _identity(whale);
        for (uint256 i = 1; i < claims; ++i) { vm.warp(clock.now_() + 1 days + 1); claimAs(whale); }
        vm.startPrank(whale);
        stakeToken.approve(address(jurors), type(uint256).max);
        jurors.stake(amount);
        vm.stopPrank();
        vm.warp(clock.now_() + 1);
    }

    // R-1: the credited stake is 490 of 3000 (16%), below the 20% level-0 quorum, so no credited round could ever reach its
    // quorum. The round runs without the gate instead: every juror may commit and the quorum is 30% of all the stake.
    function test_creditedRoundFallsBackToTheUngatedRoundWhenEligibleStakeIsBelowTheFloor() public {
        _stakeWhale(2); // 2000 uncredited: 3000 in all, 20% is 600, j2's 490 is below it
        uint256 dispute = _creditedLevelOneRound();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 1); eq(r.creditThreshold, 0);
        eq(jurors.eligibleStakeAt(1, r.snapshotAt), 490e18); eq(jurors.totalStakeAt(r.snapshotAt), 3000e18);
        // The fallback is announced: one CreditGateLifted, right after the Appealed that created the round.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        eq(_count(logs, GATE_LIFTED), 1);
        eq(_logIndex(logs, GATE_LIFTED), _logIndex(logs, APPEALED) + 1);
        Vm.Log memory lifted = logs[_logIndex(logs, GATE_LIFTED)];
        eq(uint256(lifted.topics[1]), dispute); eq(uint256(lifted.topics[2]), 1);
        (uint8 liftedLevel) = abi.decode(lifted.data, (uint8));
        eq(liftedLevel, 1);
        // The credited juror and the uncredited j1 both vote against the level-0 result: a round that admits every juror
        // reaches its 30% quorum (900) with 1000 and overturns the level-0 result.
        _commit(dispute, j1, 0); _commit(dispute, j2, 0);
        vm.warp(r.commitEnd);
        vm.prank(j1); resolution.revealVote(dispute, 0, EVIDENCE);
        vm.prank(j2); resolution.revealVote(dispute, 0, EVIDENCE);
        vm.warp(r.revealEnd);
        vm.prank(keeper); resolution.settleRound(dispute);
        (IBlinkResolution.Dispute memory d, IBlinkResolution.Round memory after_) = resolution.getDispute(dispute);
        eq(d.currentRound, 1); eq(d.appealRound, 1);
        require(after_.settled && !after_.restarted && after_.leadingChoice == 0, "decided without the gate");
    }

    function test_theFallbackRoundKeepsTheUngatedQuorum() public {
        _stakeWhale(2);
        uint256 dispute = _creditedLevelOneRound();
        _commitRevealSettle(dispute, j2, 0); // 490 is below 30% of 3000 (900): the ungated rule, not the credited one
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        eq(d.currentRound, 2); eq(d.appealRound, 1);
    }

    function test_theFallbackAlsoHoldsAfterARestart() public {
        _stakeWhale(2);
        uint256 dispute = _creditedLevelOneRound();
        _commit(dispute, j2, 0);
        (, IBlinkResolution.Round memory first) = resolution.getDispute(dispute);
        vm.warp(first.commitEnd);
        vm.prank(j2); resolution.revealVote(dispute, 0, EVIDENCE);
        vm.warp(first.revealEnd);
        vm.recordLogs();
        vm.prank(keeper); resolution.settleRound(dispute); // restarts
        // The restarted round is announced the same way: CreditGateLifted for round 2, right after RoundRestarted.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        eq(_count(logs, GATE_LIFTED), 1);
        eq(_logIndex(logs, GATE_LIFTED), _logIndex(logs, ROUND_RESTARTED) + 1);
        eq(uint256(logs[_logIndex(logs, GATE_LIFTED)].topics[2]), 2);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 1); eq(r.creditThreshold, 0);
        _commit(dispute, j1, 1); // still open to an uncredited juror
    }

    function test_aRoundWithEnoughEligibleStakeKeepsTheGate() public {
        _stakeWhale(1); // 2000 in all, 20% is 400 and j2's 490 clears it
        uint256 dispute = _creditedLevelOneRound();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.creditThreshold, p.roundCreditThreshold[1]);
        eq(_count(vm.getRecordedLogs(), GATE_LIFTED), 0); // the gate stayed, so nothing is announced
        _expectCreditRejection(dispute, j1);
    }

    // eligible x 10,000 == total x quorumBps[0]: 490 of 2450 is exactly 20%, so the credited juror can still carry the round.
    function test_exactlyAtTheFloorKeepsTheGate() public {
        _stakeExactly(2, 1450e18);
        uint256 dispute = _creditedLevelOneRound();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(jurors.eligibleStakeAt(1, r.snapshotAt), 490e18); eq(jurors.totalStakeAt(r.snapshotAt), 2450e18);
        eq(r.creditThreshold, p.roundCreditThreshold[1]);
        eq(_count(vm.getRecordedLogs(), GATE_LIFTED), 0); // exactly at the floor is not below it
        _expectCreditRejection(dispute, j1);
        _commitRevealSettle(dispute, j2, 0); // 490 meets the quorum, max(147, 490)
        (, IBlinkResolution.Round memory after_) = resolution.getDispute(dispute);
        require(after_.settled && !after_.restarted, "decided on the credited stake alone");
    }

    function test_oneWeiBelowTheFloorFallsBack() public {
        _stakeExactly(2, 1450e18 + 1);
        uint256 dispute = _creditedLevelOneRound();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(jurors.totalStakeAt(r.snapshotAt), 2450e18 + 1);
        eq(r.creditThreshold, 0);
        eq(_count(vm.getRecordedLogs(), GATE_LIFTED), 1);
        _commit(dispute, j1, 0);
    }

    // The values the check reads are final: a stake or a credit change in the block that starts the round has a later
    // timepoint than its snapshot.
    function test_theFallbackReadsFinalSnapshotValues() public {
        _stakeWhale(2);
        uint256 dispute = _creditedLevelOneRound();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        uint256 total = jurors.totalStakeAt(r.snapshotAt); uint256 eligible = jurors.eligibleStakeAt(1, r.snapshotAt);
        vm.prank(j1); jurors.stake(1e18); // the block that started the round
        jurors.syncEligibility(j2);
        eq(jurors.totalStakeAt(r.snapshotAt), total); eq(jurors.eligibleStakeAt(1, r.snapshotAt), eligible);
    }

    // The level-0 floor of a gated round: j1 (510) and j2 (490) are both credited, so the eligible stake is 1000 of 3000 and
    // clears the floor (600), and the gate stays. The level-1 share alone is 30% of 1000 = 300. j2 reveals alone with 490,
    // above 300 but below the floor of 600 (20% of all the stake), so the round restarts: the quorum is the larger of the two.
    function test_aGatedRoundNeedsTheLevelZeroFloorOfAllTheStake() public {
        _stakeWhale(2); // 2000 uncredited: 3000 in all
        uint256 dispute = _creditedLevelOneRound(true);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.creditThreshold, p.roundCreditThreshold[1]); // the gate is kept
        eq(_count(vm.getRecordedLogs(), GATE_LIFTED), 0);
        eq(jurors.eligibleStakeAt(1, r.snapshotAt), 1000e18); eq(jurors.totalStakeAt(r.snapshotAt), 3000e18);
        uint256 floor = jurors.totalStakeAt(r.snapshotAt) * p.quorumBps[0] / 10_000;
        uint256 levelShare = jurors.eligibleStakeAt(1, r.snapshotAt) * p.quorumBps[1] / 10_000;
        require(510e18 < floor && 490e18 < floor && 1000e18 >= floor, "each below the floor, together at or above it");
        require(490e18 >= levelShare && 490e18 < floor, "the weight meets the level share only");
        _commitRevealSettle(dispute, j2, 0);
        (IBlinkResolution.Dispute memory d, IBlinkResolution.Round memory after_) = resolution.getDispute(dispute);
        eq(d.currentRound, 2); eq(d.appealRound, 1); // restarted: a new round is open and the quorum was not met
        require(!after_.settled && after_.level == 1, "a fresh level-1 round");
    }

    function test_roundWithoutAThresholdKeepsAllStakeInItsQuorum() public {
        _stakeWhale(1); // phase-in is not reached, so the appeal round has threshold 0
        uint256 id = _create(100); uint256 dispute = _resultDispute(id);
        _round(dispute, 1, 1);
        vm.recordLogs();
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 1); eq(r.creditThreshold, 0);
        // A round that is ungated by the phase-in is not the fallback: nothing is announced.
        eq(_count(vm.getRecordedLogs(), GATE_LIFTED), 0);
        _commitRevealSettle(dispute, j2, 0); // 490 is below 30% of 2000
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        eq(d.currentRound, 2);
    }
}

// The first round of a dispute can carry a credit threshold too (level 0 is only required not to exceed level 1), so the
// fallback can fire when the dispute opens. The event then follows DisputeOpened, which creates the round for an indexer.
contract ProtocolGateLiftedAtOpenTest is ProtocolScenario {
    function setUp() public override {
        ProtocolBase.setUp();
        Params memory params = defaultParams();
        params.creditUnit = ONE;
        params.roundCreditThreshold = [uint32(1), 5, 10, 20];
        params.phaseInFinalizedMarkets = 0;
        _setupGeneration(params);
    }

    function test_aFirstRoundThatCannotReachItsQuorumOnCreditedStakeAnnouncesTheLiftAfterTheDisputeOpens() public {
        uint256 id = _create(100);
        _open(id); _propose(id);
        vm.recordLogs();
        vm.prank(challenger); uint256 dispute = resolution.challengeResult(id, Outcome.NO, EVIDENCE);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        eq(r.level, 0); eq(r.creditThreshold, 0); // nobody holds credit, so no eligible stake: the gate is lifted
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 liftedSignature = keccak256("CreditGateLifted(uint256,uint256,uint8)");
        bytes32 openedSignature = keccak256("DisputeOpened(uint256,uint256,address,uint8,uint256,uint8,bytes32,uint8)");
        uint256 lifted = type(uint256).max; uint256 opened = type(uint256).max; uint256 count;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(resolution)) continue;
            if (logs[i].topics[0] == liftedSignature) { lifted = i; ++count; }
            if (logs[i].topics[0] == openedSignature) opened = i;
        }
        eq(count, 1);
        eq(lifted, opened + 1);
        eq(uint256(logs[lifted].topics[1]), dispute); eq(uint256(logs[lifted].topics[2]), 0);
        eq(abi.decode(logs[lifted].data, (uint8)), 0);
    }
}
