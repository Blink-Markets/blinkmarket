// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolBase, ONE} from "./ProtocolBase.sol";
import {BlinkRegistry} from "../../src/protocol/BlinkRegistry.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Role, QuestionClass, MarketState, Outcome, Params, GenerationAddresses} from "../../src/protocol/BlinkTypes.sol";

/// Issue #28 item 10 (issue #65): INVALID can be proposed and voted on. The decisions D1 to D8 of issue #65.
contract InvalidOutcomeTest is ProtocolBase {
    BlinkRegistry internal registry;
    BlinkJurors internal jurors;
    BlinkMarkets internal markets;
    BlinkResolution internal resolution;
    address internal creator;
    address internal proposer;
    address internal challenger;
    address internal third;
    address[3] internal panel;
    uint256 internal marketId;
    Params internal p;

    uint8 internal constant YES = 0;
    uint8 internal constant NO = 1;
    uint8 internal constant INVALID = 2;
    uint8 internal constant ABSTAIN = 255;
    uint64 internal constant PAIRS = 100;
    uint256 internal constant BOND = 5 * ONE;
    uint256 internal constant SEED_CREDIT = 50;
    bytes32 internal constant SALT = keccak256("salt");
    bytes32 internal constant EVIDENCE = keccak256("evidence");
    uint256 internal constant MAKER_KEY = 0xA11CE;

    function setUp() public override {
        super.setUp();
        GenerationAddresses memory a = predictGeneration(address(this), address(0));
        p = defaultParams();
        p.creditUnit = ONE;
        p.maxCreditDiscountBps = 0; // seeded credit must not discount the bonds: the amounts are those of issue #65
        registry = new BlinkRegistry(p, a);
        jurors = new BlinkJurors(a);
        markets = new BlinkMarkets(a);
        resolution = new BlinkResolution(a);
        creator = _role("creator", Role.CREATOR);
        proposer = _role("proposer", Role.PROPOSER);
        challenger = _role("challenger", Role.CHALLENGER);
        third = _role("third", Role.CHALLENGER);
    }

    // ------------------------------------------------------------------------------------------ helpers

    function _role(string memory label, Role role) internal returns (address who) {
        who = fundedActor(label);
        approveSharesAs(who, address(registry));
        vm.prank(who); registry.register();
        vm.prank(who); registry.joinRole(role, 100 * ONE);
        approveSharesAs(who, address(markets));
        approveSharesAs(who, address(resolution));
    }

    function _juror(string memory label, uint256 amount) internal returns (address who) {
        who = fundedActor(label);
        approveSharesAs(who, address(registry));
        vm.prank(who); registry.register();
        vm.prank(who); stakeToken.approve(address(jurors), type(uint256).max);
        vm.prank(who); jurors.stake(amount * 1e18);
    }

    /// Stakes the three jurors with these weights (of 1,000 in all) and creates the market.
    function _start(uint256 a, uint256 b, uint256 c) internal {
        panel[0] = _juror("j1", a);
        panel[1] = _juror("j2", b);
        if (c != 0) panel[2] = _juror("j3", c);
        bytes32 template = markets.registerTemplate(QuestionClass.A_COMPUTABLE, EVIDENCE, "ipfs://template");
        uint64 start = clock.now_();
        vm.prank(creator);
        marketId = markets.createMarket(IBlinkMarkets.CreateArgs({
            templateId: template, specHash: EVIDENCE, specURI: "ipfs://spec", replay: false,
            closeAt: uint64(start + 3 hours), proposalDeadline: uint64(start + 1 days),
            hardDeadline: uint64(start + 4 days), maxPairs: PAIRS
        }));
    }

    function _start() internal { _start(600, 300, 100); }

    function _open() internal {
        vm.warp(markets.getMarket(marketId).openAt);
        if (markets.getMarket(marketId).state == MarketState.PENDING) markets.open(marketId);
    }

    function _propose(Outcome o) internal {
        _open();
        if (clock.now_() < markets.getMarket(marketId).closeAt) vm.warp(markets.getMarket(marketId).closeAt);
        vm.prank(proposer); resolution.propose(marketId, o, EVIDENCE, "ipfs://evidence");
    }

    function _dispute(Outcome proposed, Outcome claim) internal returns (uint256 id) {
        _propose(proposed);
        vm.prank(challenger); id = resolution.challengeResult(marketId, claim, EVIDENCE);
    }

    function _commit(uint256 id, uint256 round, address who, uint8 choice) internal {
        vm.prank(who);
        resolution.commitVote(id, keccak256(abi.encode(id, round, who, choice, SALT)));
    }

    function _reveal(uint256 id, address who, uint8 choice) internal {
        vm.prank(who); resolution.revealVote(id, choice, SALT);
    }

    /// One round: the three jurors commit and reveal these choices, and the round is settled.
    function _round(uint256 id, uint8 a, uint8 b, uint8 c) internal returns (IBlinkResolution.Round memory r) {
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(id);
        uint256 round = d.currentRound;
        uint8[3] memory choices = [a, b, c];
        for (uint256 i; i < 3; ++i) if (choices[i] != ABSTAIN) _commit(id, round, panel[i], choices[i]);
        vm.warp(clock.now_() + 1 hours);
        for (uint256 i; i < 3; ++i) if (choices[i] != ABSTAIN) _reveal(id, panel[i], choices[i]);
        vm.warp(clock.now_() + 1 hours);
        resolution.settleRound(id);
        // the current round: the one just settled, or its successor when it restarted
        (, r) = resolution.getDispute(id);
    }

    function _unanimous(uint256 id, uint8 choice) internal { _round(id, choice, choice, choice); }

    function _appeal(uint256 id, address who, Outcome choice) internal {
        vm.prank(who); resolution.appeal(id, uint8(choice));
    }

    function _finalize(uint256 id) internal {
        vm.warp(clock.now_() + 1 hours);
        resolution.finalizeDispute(id);
    }

    function _timeout() internal {
        vm.warp(markets.getMarket(marketId).hardDeadline);
        resolution.finalizeTimeout(marketId);
    }

    function _assertFinal(Outcome outcome) internal view {
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(marketId).finalOutcome), uint256(outcome));
    }

    function _seedCredit(address who, Role role) internal {
        vm.prank(address(markets)); registry.reportGain(who, role, 100 * ONE);
        eq(registry.creditOf(who, role), SEED_CREDIT);
    }

    function _seedAll() internal {
        _seedCredit(proposer, Role.PROPOSER);
        _seedCredit(challenger, Role.CHALLENGER);
        _seedCredit(third, Role.CHALLENGER);
    }

    function _won(address who, Role role) internal view {
        require(registry.creditOf(who, role) > SEED_CREDIT, "winner gains credit");
        eq(registry.roleStake(who, role), 100 * ONE);
    }

    function _lost(address who, Role role) internal view {
        require(registry.creditOf(who, role) < SEED_CREDIT, "loser loses credit");
        eq(registry.roleStake(who, role), 90 * ONE);
    }

    function _untouched(address who, Role role) internal view {
        eq(registry.creditOf(who, role), SEED_CREDIT);
        eq(registry.roleStake(who, role), 100 * ONE);
    }

    // ------------------------------------------------------------------------------------------ D1: propose INVALID

    function test_unchallengedInvalidProposalFinalizesInvalidAndPaysTheProposer() public {
        _start();
        _fill(0, 100, 6000);
        _seedCredit(proposer, Role.PROPOSER);
        uint256 before = shares.balanceOf(proposer);
        _propose(Outcome.INVALID);
        eq(shares.balanceOf(proposer), before - BOND);
        vm.warp(clock.now_() + p.resultChallengeWindow[0]);
        resolution.finalizeUnchallenged(marketId);
        _assertFinal(Outcome.INVALID);
        eq(shares.balanceOf(proposer), before);
        _won(proposer, Role.PROPOSER);
        _distribute(Shares({creator: 0, resolution: true, bountyTo: address(0), bountyToTreasury: true}));
    }

    // ------------------------------------------------------------------------------------------ D2: three choices

    function test_jurorsCanDecideEachOfTheThreeOutcomes() public {
        for (uint8 choice; choice < 3; ++choice) {
            uint256 snapshot = _snapshot();
            _start();
            Outcome proposed = choice == YES ? Outcome.NO : Outcome.YES;
            uint256 id = _dispute(proposed, Outcome(choice));
            _unanimous(id, choice);
            _finalize(id);
            _assertFinal(Outcome(choice));
            _revertTo(snapshot);
        }
    }

    function test_revealAboveTheLastChoiceReverts() public {
        _start();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _commit(id, 0, panel[0], 3);
        vm.warp(clock.now_() + 1 hours);
        vm.expectRevert(BlinkResolution.InvalidChoice.selector);
        _reveal(id, panel[0], 3);
    }

    function test_creationDisputeHasTwoChoices() public {
        _start();
        vm.warp(clock.now_() + 1);
        vm.prank(challenger); uint256 id = resolution.challengeCreation(marketId, 0, EVIDENCE);
        _commit(id, 0, panel[0], INVALID);
        vm.warp(clock.now_() + 1 hours);
        vm.expectRevert(BlinkResolution.InvalidChoice.selector);
        _reveal(id, panel[0], INVALID);
    }

    // ------------------------------------------------------------------------------------------ D3: strict majority

    function test_aPluralityRestartsTheRound() public {
        _start(400, 350, 250);
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _round(id, YES, NO, INVALID);
        _assertRestarted(id);
    }

    function test_anEvenSplitRestartsTheRound() public {
        _start(500, 500, 0);
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _round(id, NO, INVALID, ABSTAIN);
        _assertRestarted(id);
    }

    function test_aRoundWithNoRevealRestarts() public {
        _start();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _commit(id, 0, panel[0], YES);
        vm.warp(clock.now_() + 2 hours);
        resolution.settleRound(id);
        _assertRestarted(id);
    }

    function test_aStrictMajorityDecides() public {
        _start(510, 490, 0);
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        IBlinkResolution.Round memory r = _round(id, INVALID, NO, ABSTAIN);
        require(r.settled && !r.restarted, "decided");
        eq(r.leadingChoice, INVALID);
    }

    function _assertRestarted(uint256 id) internal view {
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(id);
        eq(d.currentRound, 1);
        eq(d.appealRound, 0);
    }

    // ------------------------------------------------------------------------------------------ D5: bonds back answers

    function test_aBackerOfNoCanAppealInvalidAndWin() public {
        _start();
        uint256 id = _dispute(Outcome.YES, Outcome.INVALID);
        _unanimous(id, INVALID);
        _appeal(id, third, Outcome.NO);
        _unanimous(id, NO);
        _finalize(id);
        _assertFinal(Outcome.NO);
        require(resolution.bountyWinner(marketId) == third, "first backer of the final answer");
    }

    function test_theProposalCannotBeClaimedByAChallenge() public {
        _start();
        _propose(Outcome.YES);
        vm.expectRevert(BlinkResolution.InvalidChoice.selector);
        vm.prank(challenger); resolution.challengeResult(marketId, Outcome.YES, EVIDENCE);
    }

    function test_anAppealCannotBackTheLeadingChoice() public {
        _start();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, INVALID);
        vm.expectRevert(BlinkResolution.InvalidChoice.selector);
        _appeal(id, third, Outcome.INVALID);
    }

    function test_oneAddressBacksOneAnswer() public {
        _start();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, INVALID);
        // the proposer backs YES and the challenger backs NO: neither may back another answer
        vm.expectRevert(BlinkResolution.SelfChallenge.selector);
        _appeal(id, proposer, Outcome.NO);
        vm.expectRevert(BlinkResolution.SelfChallenge.selector);
        _appeal(id, challenger, Outcome.YES);
        _appeal(id, challenger, Outcome.NO);
    }

    function test_anAppealNeedsTheRoleOfItsAnswer() public {
        _start();
        address other = _role("other-proposer", Role.PROPOSER);
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, INVALID);
        vm.expectRevert(BlinkResolution.MissingRole.selector);
        _appeal(id, other, Outcome.NO);
        vm.expectRevert(BlinkResolution.MissingRole.selector);
        _appeal(id, third, Outcome.YES);
        _appeal(id, other, Outcome.YES);
    }

    // ------------------------------------------------------------------------------------------ D6: settling the bonds

    struct Balances { uint256 proposer; uint256 challenger; uint256 third; uint256 jurors; uint256 treasury; }

    function _balances() internal view returns (Balances memory) {
        return Balances(shares.balanceOf(proposer), shares.balanceOf(challenger), shares.balanceOf(third),
            shares.balanceOf(address(jurors)), shares.balanceOf(treasury));
    }

    /// What each party ended with, counted from before any bond was posted. `tre` is the treasury's share of the bonds;
    /// each of the `slashed` role stakes also pays it a tenth of its 100 bUSD.
    function _assertPaid(Balances memory b, int256 pro, int256 cha, int256 oth, uint256 cut, uint256 tre, uint256 slashed)
        internal view
    {
        eq(shares.balanceOf(proposer), uint256(int256(b.proposer) + pro));
        eq(shares.balanceOf(challenger), uint256(int256(b.challenger) + cha));
        eq(shares.balanceOf(third), uint256(int256(b.third) + oth));
        eq(shares.balanceOf(address(jurors)), b.jurors + cut);
        eq(shares.balanceOf(treasury), b.treasury + tre + slashed * 10 * ONE);
        eq(shares.balanceOf(address(resolution)), 0);
    }

    // YES / NO / none, final NO: proposer 0, challenger 9, jurors 1.
    function test_d6_challengerWins() public {
        _start(); _seedAll();
        Balances memory b = _balances();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, NO);
        _finalize(id);
        _assertPaid(b, -5 * int256(ONE), 4 * int256(ONE), 0, ONE, 0, 1);
        _lost(proposer, Role.PROPOSER);
        _won(challenger, Role.CHALLENGER);
    }

    // YES / NO / none, final INVALID: the challenger's opening bond is returned, nobody backs INVALID.
    function test_d6_overturnedToAnAnswerNobodyBacked() public {
        _start(); _seedAll();
        Balances memory b = _balances();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, INVALID);
        _finalize(id);
        _assertPaid(b, -5 * int256(ONE), 0, 0, ONE, 4 * ONE, 1);
        _lost(proposer, Role.PROPOSER);
        _untouched(challenger, Role.CHALLENGER);
        require(resolution.bountyWinner(marketId) == address(0), "no backer");
    }

    // YES / NO / a third party backs INVALID: it takes the prize.
    function test_d6_aThirdPartyBacksTheFinalAnswer() public {
        _start(); _seedAll();
        Balances memory b = _balances();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, NO);
        _appeal(id, third, Outcome.INVALID);
        _unanimous(id, INVALID);
        _finalize(id);
        _assertPaid(b, -5 * int256(ONE), 0, 4 * int256(ONE), ONE, 0, 1);
        _lost(proposer, Role.PROPOSER);
        _untouched(challenger, Role.CHALLENGER);
        _won(third, Role.CHALLENGER);
        require(resolution.bountyWinner(marketId) == third, "first backer");
    }

    // YES / NO / the challenger appeals for NO, final INVALID: the opening bond is returned, the appeal bond is lost,
    // and the address counts as a loser.
    function test_d6_theChallengersLostAppealMakesItALoser() public {
        _start(); _seedAll();
        Balances memory b = _balances();
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, INVALID);
        _appeal(id, challenger, Outcome.NO);
        _unanimous(id, INVALID);
        _finalize(id);
        _assertPaid(b, -5 * int256(ONE), -10 * int256(ONE), 0, 3 * ONE, 12 * ONE, 2);
        _lost(proposer, Role.PROPOSER);
        _lost(challenger, Role.CHALLENGER);
    }

    // YES / INVALID / none, final YES: a proposal that stands takes the challenger's bond.
    function test_d6_aFailedInvalidClaimLosesTheBond() public {
        _start(); _seedAll();
        Balances memory b = _balances();
        uint256 id = _dispute(Outcome.YES, Outcome.INVALID);
        _unanimous(id, YES);
        _finalize(id);
        _assertPaid(b, 4 * int256(ONE), -5 * int256(ONE), 0, ONE, 0, 1);
        _won(proposer, Role.PROPOSER);
        _lost(challenger, Role.CHALLENGER);
    }

    function test_d6_anUndecidedDisputeStillReturnsEveryBond() public {
        _start(); _seedAll();
        Balances memory b = _balances();
        _dispute(Outcome.INVALID, Outcome.NO);
        _timeout();
        _assertFinal(Outcome.INVALID);
        _assertPaid(b, 0, 0, 0, 0, 0, 0);
        _untouched(proposer, Role.PROPOSER);
        _untouched(challenger, Role.CHALLENGER);
    }

    // ------------------------------------------------------------------------------------------ D4: refund at cost

    function _fill(uint8 side, uint64 quantity, uint16 price) internal {
        address maker = vm.addr(MAKER_KEY);
        address taker = actor("taker");
        if (!registry.isRegistered(maker)) {
            claimAs(maker);
            approveSharesAs(maker, address(registry));
            vm.prank(maker); registry.register();
            vm.prank(maker); registry.joinRole(Role.MAKER, 100 * ONE);
            approveSharesAs(maker, address(markets));
            vm.prank(maker); markets.depositMaker(500 * ONE);
            _role("taker", Role.TRADER);
        }
        _open();
        IBlinkMarkets.Quote memory q = IBlinkMarkets.Quote(
            marketId, EVIDENCE, maker, taker, side, quantity, price,
            clock.now_(), clock.now_() + 30, ++serial, 0, 0, 0
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, markets.hashQuote(q));
        vm.prank(taker); markets.fillQuote(q, abi.encodePacked(r, s, v));
    }

    uint256 private serial;

    function test_invalidRefundsEachPositionAtItsCost() public {
        _start();
        address maker = vm.addr(MAKER_KEY);
        address taker = actor("taker");
        _fill(0, 30, 1000); // taker YES: 3 bUSD, maker NO: 27
        _fill(1, 20, 7000); // taker NO: 14 bUSD, maker YES: 6
        _fill(0, 10, 9000); // taker YES: 9 bUSD, maker NO: 1
        // The second fill made 20 pairs on each side: 16 of the taker's 26 and 20 of the maker's 34 came back then.
        eq(markets.positionCost(marketId, taker), 10 * ONE);
        eq(markets.positionCost(marketId, maker), 14 * ONE);
        eq(markets.positionCost(marketId, taker) + markets.positionCost(marketId, maker), markets.getMarket(marketId).escrowMicros);
        _propose(Outcome.INVALID);
        vm.warp(clock.now_() + p.resultChallengeWindow[0]);
        resolution.finalizeUnchallenged(marketId);
        uint256 takerBefore = shares.balanceOf(taker);
        uint256 makerBefore = shares.balanceOf(maker);
        vm.prank(taker); markets.redeem(marketId);
        eq(shares.balanceOf(taker) - takerBefore, 10 * ONE);
        eq(markets.positionCost(marketId, taker), 0);
        vm.prank(maker); markets.redeem(marketId);
        eq(shares.balanceOf(maker) - makerBefore, 14 * ONE);
        eq(markets.getMarket(marketId).escrowMicros, 0);
    }

    // ------------------------------------------------------------------------------------------ D7, D8: fee shares

    struct Shares { uint256 creator; bool resolution; address bountyTo; bool bountyToTreasury; }

    /// The jurors keep their own share and the keeper its tip in every case. `resolution` pays the proposer; otherwise
    /// an INVALID market sends that share to the treasury and a YES or NO one to the jurors.
    function _distribute(Shares memory s) internal {
        uint256 pool = markets.feePool(marketId);
        require(pool != 0, "fees");
        bool invalid = markets.getMarket(marketId).finalOutcome == Outcome.INVALID;
        uint256 creatorShare = pool * p.creatorShareBps / 10_000;
        uint256 resolutionShare = pool * p.resolutionShareBps / 10_000;
        uint256 jurorShare = pool * p.jurorShareBps / 10_000;
        uint256 bountyShare = pool * p.bountyShareBps / 10_000;
        uint256 tip = resolutionShare * p.keeperTipBps / 10_000;
        resolutionShare -= tip;
        uint256 toCreator = invalid ? 0 : creatorShare;
        uint256 toProposer = s.resolution ? resolutionShare : 0;
        uint256 toBounty = s.bountyTo == address(0) ? 0 : bountyShare;
        uint256 toJurors = jurorShare;
        if (!invalid && !s.resolution) toJurors += resolutionShare;
        if (s.bountyTo == address(0) && !s.bountyToTreasury) toJurors += bountyShare;
        address keeper = actor("fee-keeper");

        uint256 creatorBefore = shares.balanceOf(creator);
        uint256 proposerBefore = shares.balanceOf(proposer);
        uint256 winnerBefore = s.bountyTo == address(0) ? 0 : shares.balanceOf(s.bountyTo);
        uint256 jurorsBefore = shares.balanceOf(address(jurors));
        uint256 treasuryBefore = shares.balanceOf(treasury);
        vm.prank(keeper); markets.distributeFees(marketId);
        eq(shares.balanceOf(creator) - creatorBefore, toCreator);
        if (s.bountyTo != proposer) eq(shares.balanceOf(proposer) - proposerBefore, toProposer);
        if (s.bountyTo != address(0)) eq(shares.balanceOf(s.bountyTo) - winnerBefore, toBounty);
        eq(shares.balanceOf(address(jurors)) - jurorsBefore, toJurors);
        eq(shares.balanceOf(keeper), tip);
        eq(shares.balanceOf(treasury) - treasuryBefore, pool - toCreator - toProposer - toBounty - toJurors - tip);
    }

    function test_d8_theOverturnShareGoesToTheAppellantThatWasRight() public {
        _start();
        _fill(0, 100, 6000);
        uint256 id = _dispute(Outcome.YES, Outcome.INVALID);
        _unanimous(id, INVALID);
        _appeal(id, third, Outcome.NO);
        _unanimous(id, NO);
        _finalize(id);
        _distribute(Shares({creator: 0, resolution: false, bountyTo: third, bountyToTreasury: false}));
    }

    function test_d8_aStandingYesProposalGivesTheOverturnShareToTheJurors() public {
        _start();
        _fill(0, 100, 6000);
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, YES);
        _finalize(id);
        _distribute(Shares({creator: 0, resolution: true, bountyTo: address(0), bountyToTreasury: false}));
    }

    function test_d8_aDecidedInvalidProposalPaysTheProposer() public {
        _start();
        _fill(0, 100, 6000);
        uint256 id = _dispute(Outcome.INVALID, Outcome.NO);
        _unanimous(id, INVALID);
        _finalize(id);
        _distribute(Shares({creator: 0, resolution: true, bountyTo: address(0), bountyToTreasury: true}));
    }

    function test_d8_anOverturnToInvalidPaysItsFirstBacker() public {
        _start();
        _fill(0, 100, 6000);
        uint256 id = _dispute(Outcome.YES, Outcome.INVALID);
        _unanimous(id, INVALID);
        _finalize(id);
        _distribute(Shares({creator: 0, resolution: false, bountyTo: challenger, bountyToTreasury: false}));
    }

    function test_d8_anOverturnToInvalidNobodyBackedGoesToTheTreasury() public {
        _start();
        _fill(0, 100, 6000);
        uint256 id = _dispute(Outcome.YES, Outcome.NO);
        _unanimous(id, INVALID);
        _finalize(id);
        _distribute(Shares({creator: 0, resolution: false, bountyTo: address(0), bountyToTreasury: true}));
    }

    function test_d8_noProposalSendsAllThreeSharesToTheTreasury() public {
        _start();
        _fill(0, 100, 6000);
        _timeout();
        require(resolution.undecided(marketId), "undecided");
        _distribute(Shares({creator: 0, resolution: false, bountyTo: address(0), bountyToTreasury: true}));
    }

    function test_d8_aChallengedInvalidProposalThatTimedOutUndecidedDidNotWin() public {
        _start();
        _fill(0, 100, 6000);
        _dispute(Outcome.INVALID, Outcome.NO);
        _timeout();
        require(resolution.undecided(marketId), "undecided");
        _distribute(Shares({creator: 0, resolution: false, bountyTo: address(0), bountyToTreasury: true}));
    }

    function test_d8_aDecidedRoundAppliedByTheTimeoutIsADecision() public {
        _start();
        _fill(0, 100, 6000);
        uint256 id = _dispute(Outcome.INVALID, Outcome.NO);
        _unanimous(id, INVALID);
        _timeout();
        _assertFinal(Outcome.INVALID);
        require(!resolution.undecided(marketId), "decided");
        _distribute(Shares({creator: 0, resolution: true, bountyTo: address(0), bountyToTreasury: true}));
    }

    // ------------------------------------------------------------------------------------------ state snapshots

    function _snapshot() internal returns (uint256) { return SnapshotVm(address(vm)).snapshotState(); }

    function _revertTo(uint256 id) internal { require(SnapshotVm(address(vm)).revertToState(id), "revert state"); }
}

interface SnapshotVm {
    function snapshotState() external returns (uint256);
    function revertToState(uint256) external returns (bool);
}
