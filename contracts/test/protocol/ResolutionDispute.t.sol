// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolBase, Vm, ONE} from "./ProtocolBase.sol";
import {BlinkRegistry} from "../../src/protocol/BlinkRegistry.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Role, QuestionClass, MarketState, Outcome, Params, GenerationAddresses} from "../../src/protocol/BlinkTypes.sol";

// Task 8's finalized-count fixture; positions and state hooks use real markets code.
contract DisputeMarkets is BlinkMarkets {
    uint256 internal finalized;

    constructor(GenerationAddresses memory a) BlinkMarkets(a) {}

    function seedFinalized(uint256 amount) external { finalized = amount; }
    function finalizedCount() public view override returns (uint256) { return finalized; }
}

contract ResolutionDisputeTest is ProtocolBase {
    event RoundRestarted(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, uint64 snapshotAt);
    event RoundSettled(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, uint8 choice, uint256 appealEnd);
    event Appealed(uint256 indexed disputeId, uint256 indexed round, uint8 appealRound, address indexed appellant, uint256 bond, uint8 choice);
    event log_named_uint(string key, uint256 value);
    event DisputeFinalized(uint256 indexed disputeId, uint8 choice);
    event TimeoutFinalized(uint256 indexed id, uint256 returnedBond, uint256 forfeitedBonds);
    event VoteSettled(uint256 indexed disputeId, uint256 indexed round, address indexed juror, uint256 slash, uint256 reward);

    BlinkRegistry internal registry;
    BlinkJurors internal jurors;
    DisputeMarkets internal markets;
    BlinkResolution internal resolution;
    address internal creator;
    address internal proposer;
    address internal challenger;
    address internal j1;
    address internal j2;
    address internal j3;
    uint256 internal marketId;
    uint256 internal constant BOND = ONE;
    bytes32 internal constant SALT = keccak256("salt");
    bytes32 internal constant EVIDENCE = keccak256("evidence");

    function setUp() public override {
        _setUp(2 days);
    }

    function _setUp(uint64 cooldown) internal {
        super.setUp();
        GenerationAddresses memory a = predictGeneration(address(this), address(0));
        Params memory p = defaultParams();
        p.creditUnit = ONE;
        p.jurorUnstakeCooldown = cooldown;
        registry = new BlinkRegistry(p, a);
        jurors = new BlinkJurors(a);
        markets = new DisputeMarkets(a);
        resolution = new BlinkResolution(a);
        creator = _role("creator", Role.CREATOR);
        proposer = _role("proposer", Role.PROPOSER);
        challenger = _role("challenger", Role.CHALLENGER);
        j1 = _juror("j1", 60e18);
        j2 = _juror("j2", 30e18);
        j3 = _juror("j3", 10e18);
        bytes32 template = markets.registerTemplate(QuestionClass.A_COMPUTABLE, EVIDENCE, "ipfs://template");
        uint64 start = clock.now_();
        vm.prank(creator);
        marketId = markets.createMarket(IBlinkMarkets.CreateArgs({
            templateId: template, specHash: EVIDENCE, specURI: "ipfs://spec", replay: false,
            closeAt: uint64(start + 3 hours), proposalDeadline: uint64(start + 1 days),
            hardDeadline: uint64(start + 4 days), maxPairs: 20
        }));
    }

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
        vm.prank(who); jurors.stake(amount);
    }

    function _result() internal returns (uint256 id) {
        vm.warp(markets.getMarket(marketId).openAt);
        if (markets.getMarket(marketId).state == MarketState.PENDING) markets.open(marketId);
        vm.warp(markets.getMarket(marketId).closeAt);
        vm.prank(proposer); resolution.propose(marketId, Outcome.YES, EVIDENCE, "ipfs://evidence");
        vm.prank(challenger); id = resolution.challengeResult(marketId, Outcome.NO, EVIDENCE);
    }

    function _commit(uint256 id, uint256 round, address who, uint8 choice) internal {
        vm.prank(who);
        resolution.commitVote(id, keccak256(abi.encode(id, round, who, choice, SALT)));
    }

    function _reveal(uint256 id, address who, uint8 choice) internal {
        vm.prank(who); resolution.revealVote(id, choice, SALT);
    }

    function _majority(uint256 id, uint256 round) internal {
        _commit(id, round, j1, 1); _commit(id, round, j2, 1); _commit(id, round, j3, 0);
        vm.warp(clock.now_() + 1 hours);
        _reveal(id, j1, 1); _reveal(id, j2, 1); _reveal(id, j3, 0);
        vm.warp(clock.now_() + 1 hours);
        resolution.settleRound(id);
    }

    function test_honestMajorityOverturnsLie() public {
        uint256 id = _result();
        uint256 before = shares.balanceOf(challenger);
        _majority(id, 0);
        vm.warp(clock.now_() + 1 hours);
        resolution.finalizeDispute(id);
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(marketId).finalOutcome), uint256(Outcome.NO));
        eq(shares.balanceOf(challenger), before + BOND + BOND * 8000 / 10000);
        uint256 tokenBefore = stakeToken.balanceOf(j1);
        resolution.settleVote(id, 0, j3);
        resolution.settleVote(id, 0, j1);
        resolution.settleVote(id, 0, j2);
        eq(jurors.stakeAt(j3, clock.now_()), 95e17);
        eq(stakeToken.balanceOf(j1), tokenBefore + uint256(5e17) * 60 / 90);
        eq(jurors.openVotes(j1), 0);
        eq(registry.roleStake(proposer, Role.PROPOSER), 90 * ONE);
        eq(registry.creditOf(j1, Role.JUROR), 20);
        require(resolution.bountyWinner(marketId) == challenger, "bounty winner");
        vm.warp(clock.now_() + 7 days);
        uint256 sharesBefore = shares.balanceOf(j1);
        vm.prank(j1); jurors.claimRewards();
        require(shares.balanceOf(j1) > sharesBefore, "streamed reward");
        eq(shares.balanceOf(address(resolution)), 0);
    }

    function test_stakeAfterSnapshotHasNoWeight() public {
        uint256 id = _result();
        address late = _juror("late", 100e18);
        vm.expectRevert(BlinkResolution.NoWeight.selector);
        _commit(id, 0, late, 1);
    }

    function test_splitStakeSameWeight() public {
        vm.prank(j1); jurors.stake(40e18);
        uint256 id = _result();
        _majority(id, 0);
        (, IBlinkResolution.Round memory first) = resolution.getDispute(id);
        vm.warp(clock.now_() + 1 hours);
        resolution.finalizeDispute(id);
        // Compare one 100-token identity with two identities totaling 100 on a fresh dispute.
        address a = _juror("split-a", 50e18);
        address b = _juror("split-b", 50e18);
        vm.warp(clock.now_() + 1);
        // A second market uses the same real market creation path.
        bytes32 template = markets.registerTemplate(QuestionClass.A_COMPUTABLE, EVIDENCE, "ipfs://template");
        uint64 start = clock.now_();
        vm.prank(creator);
        marketId = markets.createMarket(IBlinkMarkets.CreateArgs(template, keccak256("second"), "ipfs://second", false,
            start + 3 hours, start + 1 days, start + 4 days, 20));
        vm.prank(proposer); registry.addRoleStake(Role.PROPOSER, 10 * ONE);
        id = _result();
        _commit(id, 0, a, 1); _commit(id, 0, b, 1); _commit(id, 0, j2, 1); _commit(id, 0, j3, 0);
        vm.warp(clock.now_() + 1 hours);
        _reveal(id, a, 1); _reveal(id, b, 1); _reveal(id, j2, 1); _reveal(id, j3, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        (, IBlinkResolution.Round memory second) = resolution.getDispute(id);
        eq(first.revealedWeight[1], second.revealedWeight[1]);
        eq(first.leadingChoice, second.leadingChoice);
    }

    function test_noQuorumRestartsRound() public {
        _juror("reserve", 100e18);
        uint256 id = _result();
        // j3 has 5% of snapshot stake, below the 20% quorum.
        _commit(id, 0, j3, 1);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j3, 1);
        vm.warp(clock.now_() + 1 hours);
        vm.expectEmit(true, false, false, true);
        emit RoundRestarted(id, 1, 0, uint64(clock.now_() - 1));
        resolution.settleRound(id);
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(id);
        eq(d.currentRound, 1); eq(d.appealRound, 0);
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.DISPUTED));
        resolution.settleVote(id, 0, j3);
        eq(jurors.openVotes(j3), 0);
    }

    function test_nonRevealIsSlashed() public {
        uint256 id = _result();
        _commit(id, 0, j1, 1); _commit(id, 0, j3, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        resolution.settleVote(id, 0, j3);
        eq(jurors.stakeAt(j3, clock.now_()), 9e18);
        eq(jurors.openVotes(j3), 0);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 0, j3);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        resolution.settleVote(id, 0, j3); // final credit after an earlier slash/unlock
        resolution.settleVote(id, 0, j1);
        eq(jurors.openVotes(j3), 0);
    }

    function test_conflictedJurorsCannotCommit() public {
        uint256 makerKey = 0xA11CE;
        address maker = vm.addr(makerKey);
        claimAs(maker);
        approveSharesAs(maker, address(registry));
        vm.prank(maker); registry.register();
        vm.prank(maker); registry.joinRole(Role.MAKER, 100 * ONE);
        approveSharesAs(maker, address(markets));
        vm.prank(maker); markets.depositMaker(ONE);
        vm.prank(j1); registry.joinRole(Role.TRADER, 100 * ONE);
        approveSharesAs(j1, address(markets));
        vm.warp(markets.getMarket(marketId).openAt);
        markets.open(marketId);
        IBlinkMarkets.Quote memory q = IBlinkMarkets.Quote(
            marketId, EVIDENCE, maker, j1, 0, 1, 5000,
            clock.now_(), clock.now_() + 30, 1, 0, 0, 0
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(makerKey, markets.hashQuote(q));
        vm.prank(j1); markets.fillQuote(q, abi.encodePacked(r, s, v));
        (uint256 yes, uint256 no) = markets.getPosition(marketId, j1);
        eq(yes, 1); eq(no, 0);
        uint256 id = _result();
        address[4] memory conflicted = [creator, proposer, challenger, j1];
        for (uint256 i; i < conflicted.length; ++i) {
            vm.expectRevert(BlinkResolution.ConflictedJuror.selector);
            _commit(id, 0, conflicted[i], 1);
        }
    }

    function test_appealDoublesBondAndRaisesThreshold() public {
        uint256 id = _result(); _majority(id, 0);
        uint256 before = shares.balanceOf(proposer);
        markets.seedFinalized(3);
        // j1 earns the level-1 credit before the appeal, a second ahead of its snapshot; the registry tells the jurors
        vm.prank(address(markets)); registry.reportGain(j1, Role.JUROR, 5 * ONE);
        vm.warp(clock.now_() + 1);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        eq(shares.balanceOf(proposer), before - 2 * BOND);
        (IBlinkResolution.Dispute memory d, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(d.appealRound, 1); eq(d.lastBond, 2 * BOND);
        require(jurors.eligibleAt(j1, 1, r.snapshotAt) && !jurors.eligibleAt(j2, 1, r.snapshotAt), "eligibility");
        vm.expectRevert(BlinkResolution.InsufficientCredit.selector); _commit(id, 1, j2, 1);
        // credit that arrives after the snapshot does not admit a juror to the round
        vm.prank(address(markets)); registry.reportGain(j2, Role.JUROR, 5 * ONE);
        vm.expectRevert(BlinkResolution.InsufficientCredit.selector); _commit(id, 1, j2, 1);
        _commit(id, 1, j1, 1);
    }

    function test_maxRoundsStopsAppeals() public {
        uint256 id = _result(); _majority(id, 0);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _majority(id, 1);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _majority(id, 2);
        vm.expectRevert(BlinkResolution.NoMoreAppeals.selector);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        eq(shares.balanceOf(address(resolution)), 0);
    }

    function _creation() internal returns (uint256 id) {
        vm.warp(clock.now_() + 1);
        vm.prank(challenger); id = resolution.challengeCreation(marketId, 0, EVIDENCE);
    }

    function test_creationUpheldCancelsMarketAndPaysChallenger() public {
        vm.prank(address(markets)); registry.reportGain(creator, Role.CREATOR, 20 * ONE);
        uint256 id = _creation(); uint256 before = shares.balanceOf(challenger);
        _majority(id, 0);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.CANCELLED));
        eq(shares.balanceOf(challenger), before + BOND + BOND * 8000 / 10000);
        eq(registry.creditOf(creator, Role.CREATOR), 0);
        eq(registry.roleStake(creator, Role.CREATOR), 90 * ONE);
        eq(markets.openPayoutTotal(), 0);
    }

    function test_loserCanBeSettledByThirdParty() public {
        uint256 id = _result(); _majority(id, 0);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        vm.prank(actor("keeper")); resolution.settleVote(id, 0, j3);
        eq(jurors.stakeAt(j3, clock.now_()), 95e17);
        eq(jurors.openVotes(j3), 0);
    }

    function test_coherentCannotClaimBeforeAllLosersSettled() public {
        uint256 id = _result(); _majority(id, 0);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        vm.expectRevert(BlinkResolution.LosersPending.selector); resolution.settleVote(id, 0, j1);
        resolution.settleVote(id, 0, j3);
        resolution.settleVote(id, 0, j1);
    }

    function _timeout() internal {
        vm.warp(markets.getMarket(marketId).hardDeadline);
        resolution.finalizeTimeout(marketId);
    }

    function _assertFinal(Outcome outcome) internal view {
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.FINAL));
        eq(uint256(markets.getMarket(marketId).finalOutcome), uint256(outcome));
    }

    function _assertJurorsFunded() internal view {
        require(jurorsCovered(jurors), "funded");
    }

    function _noOpenVotes() internal view {
        eq(jurors.openVotes(j1) + jurors.openVotes(j2) + jurors.openVotes(j3), 0);
    }

    function test_timeoutSlashesWithheldRevealsToTreasury() public {
        uint256 id = _result(); _commit(id, 0, j1, 1); _commit(id, 0, j2, 1); _commit(id, 0, j3, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j2, 1);
        uint256 treasuryBefore = stakeToken.balanceOf(treasury);
        uint256 jurorsBefore = stakeToken.balanceOf(address(jurors));
        vm.warp(markets.getMarket(marketId).hardDeadline); resolution.finalizeTimeout(marketId);
        // The event carries what was slashed, also when it went to the treasury.
        vm.expectEmit(true, true, true, true);
        emit VoteSettled(id, 0, j1, 6e18, 0);
        resolution.settleVote(id, 0, j1); resolution.settleVote(id, 0, j2); resolution.settleVote(id, 0, j3);
        // j1 and j3 never revealed: 10% of their weight goes to the treasury. j2 revealed and keeps its stake.
        eq(jurors.stakeAt(j1, clock.now_()), 54e18);
        eq(jurors.stakeAt(j2, clock.now_()), 30e18);
        eq(jurors.stakeAt(j3, clock.now_()), 9e18);
        eq(stakeToken.balanceOf(treasury), treasuryBefore + 7e18);
        eq(stakeToken.balanceOf(address(jurors)), jurorsBefore - 7e18);
        eq(jurors.undistributedSlashed(), 0);
        eq(jurors.openVotes(j1), 0); eq(jurors.openVotes(j2), 0); eq(jurors.openVotes(j3), 0);
        eq(registry.creditOf(j1, Role.JUROR), 0);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 0, j1);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 0, j2);
        require(jurorsCovered(jurors), "funded");
    }

    function test_timeoutWithOpenAppealFinalizesTheAppealedResult() public {
        uint256 id = _result();
        uint256 proposerBefore = shares.balanceOf(proposer); uint256 challengerBefore = shares.balanceOf(challenger);
        _majority(id, 0); // NO: the challenger side wins round 0
        address appellant = _role("appellant", Role.PROPOSER);
        uint256 appellantBefore = shares.balanceOf(appellant);
        vm.prank(appellant); resolution.appeal(id, uint8(Outcome.YES));
        vm.warp(markets.getMarket(marketId).hardDeadline);
        vm.expectEmit(true, false, false, true);
        emit DisputeFinalized(id, 1);
        resolution.finalizeTimeout(marketId);
        _assertFinal(Outcome.NO);
        // The losing side (the proposal bond and the appeal bond) forfeits, less the jurors' cut.
        eq(shares.balanceOf(challenger), challengerBefore + BOND + 3 * BOND * 8000 / 10000);
        eq(shares.balanceOf(proposer), proposerBefore);
        eq(shares.balanceOf(appellant), appellantBefore - 2 * BOND);
        eq(jurors.rewardsOwed(), 3 * BOND * 2000 / 10000);
        eq(shares.balanceOf(address(resolution)), 0);
        eq(registry.roleStake(proposer, Role.PROPOSER), 90 * ONE);
        eq(registry.roleStake(appellant, Role.PROPOSER), 90 * ONE);
        require(registry.creditOf(challenger, Role.CHALLENGER) != 0, "challenger credit");
        require(resolution.bountyWinner(marketId) == challenger, "bounty winner");
        // The votes of the decided round are judged against its choice.
        vm.expectRevert(BlinkResolution.LosersPending.selector); resolution.settleVote(id, 0, j1);
        uint256 tokenBefore = stakeToken.balanceOf(j1);
        resolution.settleVote(id, 0, j3); resolution.settleVote(id, 0, j1); resolution.settleVote(id, 0, j2);
        eq(jurors.stakeAt(j3, clock.now_()), 95e17);
        eq(stakeToken.balanceOf(j1), tokenBefore + uint256(5e17) * 60 / 90);
        eq(registry.creditOf(j1, Role.JUROR), 20);
        _noOpenVotes();
        _assertJurorsFunded();
    }

    function test_timeoutSlashesEachWithheldRevealOnceAcrossRestartedRounds() public {
        uint256 id = _result();
        _commit(id, 0, j1, 1); _commit(id, 0, j3, 0);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // no reveals: restart
        resolution.settleVote(id, 0, j1); // before the timeout: ordinary slash into the juror pool
        eq(jurors.stakeAt(j1, clock.now_()), 54e18);
        eq(jurors.undistributedSlashed(), 6e18);
        _commit(id, 1, j2, 1);
        uint256 treasuryBefore = stakeToken.balanceOf(treasury);
        vm.warp(markets.getMarket(marketId).hardDeadline); resolution.finalizeTimeout(marketId);
        resolution.settleVote(id, 0, j3); // round 0 vote left open at the timeout
        resolution.settleVote(id, 1, j2); // vote of the round that was open at the timeout
        eq(jurors.stakeAt(j3, clock.now_()), 9e18);
        eq(jurors.stakeAt(j2, clock.now_()), 27e18);
        eq(jurors.stakeAt(j1, clock.now_()), 54e18);
        eq(stakeToken.balanceOf(treasury), treasuryBefore + 4e18);
        eq(jurors.undistributedSlashed(), 6e18);
        eq(jurors.openVotes(j1) + jurors.openVotes(j2) + jurors.openVotes(j3), 0);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 0, j1);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 0, j3);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 1, j2);
        require(jurorsCovered(jurors), "funded");
    }

    function test_timeoutReturnsBothBondsOfResultDispute() public {
        uint256 proposerBefore = shares.balanceOf(proposer); uint256 challengerBefore = shares.balanceOf(challenger);
        _result();
        eq(shares.balanceOf(address(resolution)), 2 * BOND);
        vm.warp(markets.getMarket(marketId).hardDeadline); resolution.finalizeTimeout(marketId);
        eq(shares.balanceOf(proposer), proposerBefore); eq(shares.balanceOf(challenger), challengerBefore);
        eq(shares.balanceOf(address(resolution)), 0); eq(jurors.rewardsOwed(), 0);
        eq(uint256(markets.getMarket(marketId).finalOutcome), uint256(Outcome.INVALID));
    }

    function test_timeoutReturnsChallengerBondOfCreationDispute() public {
        uint256 challengerBefore = shares.balanceOf(challenger);
        _creation();
        eq(shares.balanceOf(address(resolution)), BOND);
        vm.warp(markets.getMarket(marketId).hardDeadline); resolution.finalizeTimeout(marketId);
        eq(shares.balanceOf(challenger), challengerBefore);
        eq(shares.balanceOf(address(resolution)), 0); eq(jurors.rewardsOwed(), 0);
        eq(uint256(markets.getMarket(marketId).finalOutcome), uint256(Outcome.INVALID));
    }

    function test_timeoutKeepsTheLatestDecidedRoundAcrossAppealsOnBothSides() public {
        uint256 id = _result();
        uint256 proposerBefore = shares.balanceOf(proposer); uint256 challengerBefore = shares.balanceOf(challenger);
        _majority(id, 0); // challenger side wins round 0
        address proposerAppellant = _role("proposer appellant", Role.PROPOSER);
        uint256 pAppBefore = shares.balanceOf(proposerAppellant);
        vm.prank(proposerAppellant); resolution.appeal(id, uint8(Outcome.YES));
        _commit(id, 1, j1, 0); _commit(id, 1, j2, 0); _commit(id, 1, j3, 1);
        vm.warp(clock.now_() + 1 hours);
        _reveal(id, j1, 0); _reveal(id, j2, 0); _reveal(id, j3, 1);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id); // proposer side wins round 1
        address challengerAppellant = _role("challenger appellant", Role.CHALLENGER);
        uint256 cAppBefore = shares.balanceOf(challengerAppellant);
        vm.prank(challengerAppellant); resolution.appeal(id, uint8(Outcome.NO));
        eq(shares.balanceOf(address(resolution)), 2 * BOND + 2 * BOND + 4 * BOND);
        _timeout();
        _assertFinal(Outcome.YES);
        uint256 prizes = 5 * BOND * 8000 / 10000;
        eq(shares.balanceOf(proposer), proposerBefore + BOND + prizes / 3); // posted before `proposerBefore` was read
        eq(shares.balanceOf(proposerAppellant), pAppBefore + prizes - prizes / 3);
        eq(shares.balanceOf(challenger), challengerBefore);
        eq(shares.balanceOf(challengerAppellant), cAppBefore - 4 * BOND);
        eq(shares.balanceOf(address(resolution)), 0); eq(jurors.rewardsOwed(), 5 * BOND * 2000 / 10000);
        require(resolution.bountyWinner(marketId) == proposer, "bounty winner");
        resolution.settleVote(id, 0, j1); resolution.settleVote(id, 0, j2); resolution.settleVote(id, 1, j3);
        resolution.settleVote(id, 0, j3); resolution.settleVote(id, 1, j1); resolution.settleVote(id, 1, j2);
        // Round 1 is the decided one: it alone moves juror credit.
        eq(registry.creditOf(j1, Role.JUROR), 20);
        eq(registry.creditOf(j3, Role.JUROR), 0);
        _noOpenVotes();
        _assertJurorsFunded();
    }

    function test_restartedRoundSlashesOnlyNonRevealers() public {
        uint256 id = _result();
        _commit(id, 0, j2, 0); _commit(id, 0, j3, 1);
        // No reveals makes a tie with no winning weight, even though committed quorum is met.
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id);
        resolution.settleVote(id, 0, j2);
        eq(jurors.stakeAt(j2, clock.now_()), 27e18);
        _commit(id, 1, j1, 1);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        vm.expectRevert(BlinkResolution.LosersPending.selector); resolution.settleVote(id, 1, j1);
        resolution.settleVote(id, 0, j3);
        uint256 before = stakeToken.balanceOf(j1); resolution.settleVote(id, 1, j1);
        eq(stakeToken.balanceOf(j1), before + 4e18);
    }

    function test_tiedRevealersUnlockWithoutSlash() public {
        _juror("reserve", 100e18);
        uint256 id = _result();
        // Move j1's 30 tokens before the next dispute snapshot through a restart.
        vm.prank(j1); jurors.requestUnstake(30e18);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id);
        _commit(id, 1, j1, 0); _commit(id, 1, j2, 1); _commit(id, 1, j3, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0); _reveal(id, j2, 1);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        resolution.settleVote(id, 1, j1); resolution.settleVote(id, 1, j2); resolution.settleVote(id, 1, j3);
        eq(jurors.stakeAt(j1, clock.now_()), 30e18); eq(jurors.stakeAt(j2, clock.now_()), 30e18);
        eq(jurors.stakeAt(j3, clock.now_()), 9e18);
    }

    function test_creationRejectedAllowsLaterResultDispute() public {
        uint256 id = _creation();
        _commit(id, 0, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        // The rejected challenge gave the market its lost trading time back, so closeAt moved later: wait for it.
        uint64 closeAt = markets.getMarket(marketId).closeAt;
        if (clock.now_() < closeAt) vm.warp(closeAt);
        vm.prank(proposer); resolution.propose(marketId, Outcome.YES, EVIDENCE, "ipfs://evidence");
        vm.prank(challenger); registry.addRoleStake(Role.CHALLENGER, 10 * ONE);
        vm.prank(challenger); uint256 resultId = resolution.challengeResult(marketId, Outcome.NO, EVIDENCE);
        require(resultId != id, "new dispute");
    }

    function test_decidedTimeoutSlashesAndUnlocksTheLosingAppellantRole() public {
        uint256 id = _result(); _majority(id, 0);
        address appellant = _role("appellant", Role.PROPOSER);
        uint256 before = shares.balanceOf(appellant);
        vm.prank(appellant); resolution.appeal(id, uint8(Outcome.YES));
        vm.expectRevert(BlinkResolution.ConflictedJuror.selector); _commit(id, 1, appellant, 0);
        _timeout();
        eq(shares.balanceOf(appellant), before - 2 * BOND);
        eq(registry.roleStake(appellant, Role.PROPOSER), 90 * ONE);
        vm.prank(appellant); registry.requestRoleExit(Role.PROPOSER);
        vm.warp(clock.now_() + 1 days);
        vm.prank(appellant); registry.withdrawRole(Role.PROPOSER);
        resolution.settleVote(id, 0, j3); resolution.settleVote(id, 0, j1); resolution.settleVote(id, 0, j2);
        eq(shares.balanceOf(address(resolution)), 0);
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.finalizeTimeout(marketId);
    }

    function test_timeoutFinalizesADecidedRoundThatWasNeverFinalized() public {
        uint256 id = _result();
        uint256 challengerBefore = shares.balanceOf(challenger);
        _majority(id, 0);
        vm.warp(markets.getMarket(marketId).hardDeadline);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); resolution.finalizeDispute(id);
        vm.recordLogs();
        resolution.finalizeTimeout(marketId);
        // The market did not end INVALID by timeout, so no TimeoutFinalized is emitted.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            require(logs[i].topics[0] != TimeoutFinalized.selector, "no timeout event");
        }
        _assertFinal(Outcome.NO);
        eq(shares.balanceOf(challenger), challengerBefore + BOND + BOND * 8000 / 10000);
        eq(shares.balanceOf(address(resolution)), 0);
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(id);
        require(d.settled && !d.timedOut, "finalized as a decided dispute");
    }

    function test_timeoutKeepsTheDecidedResultWhenLaterRoundsOnlyRestarted() public {
        uint256 id = _result();
        _majority(id, 0); // NO
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // nobody commits: restart
        _commit(id, 2, j3, 0);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // never revealed: restart
        _commit(id, 3, j1, 0); _commit(id, 3, j2, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        _timeout(); // round 3 is still open
        _assertFinal(Outcome.NO);
        // Read after the timeout, whose bond money reaches the treasury in the same token as the slashes.
        uint256 treasuryBefore = stakeToken.balanceOf(treasury);
        eq(registry.roleStake(proposer, Role.PROPOSER), 90 * ONE);
        eq(shares.balanceOf(address(resolution)), 0);
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(id);
        eq(d.currentRound, 3);
        // A restarted round of the appeal level, which never decided: its withheld reveal is slashed to the treasury.
        resolution.settleVote(id, 2, j3);
        eq(stakeToken.balanceOf(treasury), treasuryBefore + 1e18);
        eq(jurors.undistributedSlashed(), 0);
        // The round that was never settled: only the withheld reveal is slashed, to the treasury.
        vm.expectEmit(true, true, true, true);
        emit VoteSettled(id, 3, j2, 3e18, 0);
        resolution.settleVote(id, 3, j2);
        resolution.settleVote(id, 3, j1);
        eq(jurors.stakeAt(j1, clock.now_()), 60e18);
        eq(jurors.stakeAt(j2, clock.now_()), 27e18);
        eq(stakeToken.balanceOf(treasury), treasuryBefore + 4e18);
        resolution.settleVote(id, 0, j3); resolution.settleVote(id, 0, j1); resolution.settleVote(id, 0, j2);
        eq(jurors.stakeAt(j3, clock.now_()), 85e17);
        eq(registry.creditOf(j1, Role.JUROR), 20);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 3, j1);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 3, j2);
        _noOpenVotes();
        _assertJurorsFunded();
    }

    function test_decidedTimeoutSettlesCreditOfAVoteSlashedBeforeIt() public {
        uint256 id = _result();
        _commit(id, 0, j1, 1); _commit(id, 0, j3, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        resolution.settleVote(id, 0, j3); // withheld reveal, slashed before the deadline
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _timeout();
        vm.expectEmit(true, true, true, true);
        emit VoteSettled(id, 0, j3, 0, 0);
        resolution.settleVote(id, 0, j3); // final-round credit
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 0, j3);
        uint256 before = stakeToken.balanceOf(j1);
        resolution.settleVote(id, 0, j1);
        eq(stakeToken.balanceOf(j1), before + 1e18);
        eq(jurors.stakeAt(j3, clock.now_()), 9e18);
        _noOpenVotes();
    }

    function test_appealLevelSlashWaitsForADecisionAndGoesToTheTreasuryWithoutOne() public {
        uint256 id = _result(); _majority(id, 0);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _commit(id, 1, j1, 0);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // never revealed: restart
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.settleVote(id, 1, j1);
        _timeout();
        // Read after the timeout, whose bond money reaches the treasury in the same token as the slashes.
        uint256 treasuryBefore = stakeToken.balanceOf(treasury);
        vm.expectEmit(true, true, true, true);
        emit VoteSettled(id, 1, j1, 6e18, 0);
        resolution.settleVote(id, 1, j1);
        eq(stakeToken.balanceOf(treasury), treasuryBefore + 6e18);
        eq(jurors.undistributedSlashed(), 0);
        eq(jurors.openVotes(j1), 1); // the round 0 vote is still to be settled
        _assertJurorsFunded();
    }

    function test_appealLevelSlashGoesIntoItsPoolOnceThatLevelDecides() public {
        uint256 id = _result(); _majority(id, 0);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _commit(id, 1, j1, 0);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // never revealed: restart
        _majority(id, 2);
        resolution.settleVote(id, 1, j1);
        eq(jurors.stakeAt(j1, clock.now_()), 54e18);
        eq(jurors.undistributedSlashed(), 6e18);
    }

    function test_commitIsRefusedWhenALateRestartLeavesNoTimeToReveal() public {
        uint256 id = _result();
        uint256 deadline = markets.getMarket(marketId).hardDeadline;
        Params memory p = registry.params();
        vm.warp(deadline - p.commitSeconds - p.revealSeconds + 1);
        resolution.settleRound(id); // a late restart: the new reveal window ends after the hard deadline
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(r.revealEnd, deadline + 1);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); _commit(id, 1, j1, 1);
        eq(jurors.openVotes(j1), 0);
    }

    function test_commitIsAcceptedWhenTheRevealWindowEndsAtTheHardDeadline() public {
        uint256 id = _result();
        uint256 deadline = markets.getMarket(marketId).hardDeadline;
        Params memory p = registry.params();
        vm.warp(deadline - p.commitSeconds - p.revealSeconds);
        resolution.settleRound(id);
        _commit(id, 1, j1, 1);
        vm.warp(deadline - 1);
        _reveal(id, j1, 1);
    }

    /// Appeals the decided round, and lets the appeal round restart because nobody votes in it.
    function _stalledAppeal(uint256 id, address appellant) internal {
        (, IBlinkResolution.Round memory decided) = resolution.getDispute(id);
        // These disputes only see YES/NO (or reject/uphold), so the appellant backs the other one.
        vm.prank(appellant); resolution.appeal(id, 1 - decided.leadingChoice);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id);
    }

    function _exitRole(address who, Role role) internal {
        vm.prank(who); registry.requestRoleExit(role);
        vm.warp(clock.now_() + 1 days);
        vm.prank(who); registry.withdrawRole(role);
    }

    function test_timeoutReturnsTheBondOfAnAppealWhoseRoundsOnlyRestarted() public {
        uint256 id = _result();
        uint256 challengerBefore = shares.balanceOf(challenger);
        _majority(id, 0); // NO: the challenger side wins round 0
        address appellant = _role("appellant", Role.PROPOSER);
        vm.prank(address(markets)); registry.reportGain(appellant, Role.PROPOSER, 20 * ONE);
        uint256 credit = registry.creditOf(appellant, Role.PROPOSER);
        require(credit != 0, "credit to lose");
        uint256 appellantBefore = shares.balanceOf(appellant);
        _stalledAppeal(id, appellant);
        _timeout();
        _assertFinal(Outcome.NO);
        eq(shares.balanceOf(appellant), appellantBefore);
        eq(registry.roleStake(appellant, Role.PROPOSER), 100 * ONE);
        eq(registry.creditOf(appellant, Role.PROPOSER), credit);
        // Round 0's result stands: its losing bond is still forfeited.
        eq(shares.balanceOf(challenger), challengerBefore + BOND + BOND * 8000 / 10000);
        eq(registry.roleStake(proposer, Role.PROPOSER), 90 * ONE);
        eq(jurors.rewardsOwed(), BOND * 2000 / 10000);
        eq(shares.balanceOf(address(resolution)), 0);
        _exitRole(appellant, Role.PROPOSER); // the appeal's role lock is released
    }

    function test_stalledAppealByTheProposerForfeitsOnlyTheProposalBond() public {
        uint256 id = _result();
        uint256 proposerBefore = shares.balanceOf(proposer); // already posted the proposal bond
        uint256 challengerBefore = shares.balanceOf(challenger);
        _majority(id, 0);
        _stalledAppeal(id, proposer);
        _timeout();
        _assertFinal(Outcome.NO);
        eq(shares.balanceOf(proposer), proposerBefore);
        eq(shares.balanceOf(challenger), challengerBefore + BOND + BOND * 8000 / 10000);
        eq(registry.roleStake(proposer, Role.PROPOSER), 90 * ONE);
        eq(shares.balanceOf(address(resolution)), 0);
        _exitRole(proposer, Role.PROPOSER);
    }

    function test_timeoutReturnsOnlyTheLatestBondWhenTheSecondAppealStalls() public {
        uint256 id = _result();
        _majority(id, 0); // NO
        _stalledAppeal(id, proposer);
        _commit(id, 2, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id); // level 1 decides YES
        address appellant = _role("appellant", Role.CHALLENGER);
        uint256 appellantBefore = shares.balanceOf(appellant);
        uint256 proposerBefore = shares.balanceOf(proposer);
        _stalledAppeal(id, appellant);
        _timeout();
        _assertFinal(Outcome.YES);
        eq(shares.balanceOf(appellant), appellantBefore);
        // The proposer's two bonds win the challenge bond; its earlier stalled round changes nothing.
        eq(shares.balanceOf(proposer), proposerBefore + 3 * BOND + BOND * 8000 / 10000);
        eq(registry.roleStake(challenger, Role.CHALLENGER), 90 * ONE);
        eq(shares.balanceOf(address(resolution)), 0);
    }

    function test_timeoutReturnsAStalledAppealBondOfAnUpheldCreationChallenge() public {
        uint256 id = _creation(); uint256 challengerBefore = shares.balanceOf(challenger);
        _majority(id, 0); // upheld
        address appellant = _role("appellant", Role.CREATOR);
        uint256 appellantBefore = shares.balanceOf(appellant);
        _stalledAppeal(id, appellant);
        _timeout();
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.CANCELLED));
        eq(shares.balanceOf(appellant), appellantBefore);
        eq(registry.roleStake(appellant, Role.CREATOR), 100 * ONE);
        // The challenge bond back and the creation bond less the jurors' cut.
        eq(shares.balanceOf(challenger), challengerBefore + BOND + BOND * 8000 / 10000);
        eq(registry.roleStake(creator, Role.CREATOR), 90 * ONE);
        eq(shares.balanceOf(address(resolution)), 0);
        _exitRole(appellant, Role.CREATOR);
    }

    function test_timeoutReturnsAStalledAppealBondOfARejectedCreationChallenge() public {
        uint256 creatorBefore = shares.balanceOf(creator); // already holds the creation bond in markets
        uint256 id = _creation();
        _commit(id, 0, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id); // rejected
        address appellant = _role("appellant", Role.CHALLENGER);
        uint256 appellantBefore = shares.balanceOf(appellant);
        _stalledAppeal(id, appellant);
        _timeout();
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.OPEN));
        eq(shares.balanceOf(appellant), appellantBefore);
        eq(registry.roleStake(appellant, Role.CHALLENGER), 100 * ONE);
        eq(registry.roleStake(challenger, Role.CHALLENGER), 90 * ONE);
        // The challenge bond less the jurors' cut; the creation bond stays with the reopened market.
        eq(shares.balanceOf(creator), creatorBefore + BOND * 8000 / 10000);
        eq(shares.balanceOf(address(resolution)), 0);
        _exitRole(appellant, Role.CHALLENGER);
    }

    /// Restarted and decided rounds before the appeal, a restarted and an open round after it.
    function testFuzz_everyVoteSettlesInAnyOrderAfterADecidedTimeout(uint256 seed) public {
        uint256 id = _result();
        _commit(id, 0, j3, 0);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // restart
        _commit(id, 1, j1, 1); _commit(id, 1, j2, 0); _commit(id, 1, j3, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 1); _reveal(id, j2, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id); // NO
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _commit(id, 2, j1, 0);
        vm.warp(clock.now_() + 2 hours); resolution.settleRound(id); // restart
        _commit(id, 3, j2, 0); _commit(id, 3, j3, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j2, 0);

        uint256[7] memory rounds = [uint256(0), 1, 1, 1, 2, 3, 3];
        address[7] memory voters = [j3, j1, j2, j3, j1, j2, j3];
        uint256 j1Before = stakeToken.balanceOf(j1);
        // Some of the withheld reveals of level 0 are slashed before the deadline.
        if (seed & 1 != 0) resolution.settleVote(id, 0, j3);
        if (seed & 2 != 0) resolution.settleVote(id, 1, j3);
        // The restarted round of level 1 cannot be settled while that level has no decided round.
        if (seed & 4 != 0) {
            vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.settleVote(id, 2, j1);
        }
        _timeout();
        _assertFinal(Outcome.NO);
        // Read after the timeout, whose bond money reaches the treasury in the same token as the slashes.
        uint256 treasuryBefore = stakeToken.balanceOf(treasury);

        // Call settleVote in a random order until every vote reports AlreadySettled.
        bool[7] memory done;
        uint256 remaining = 7;
        uint256 random = seed;
        for (uint256 step; remaining != 0; ++step) {
            require(step < 2000, "a vote cannot be settled");
            random = uint256(keccak256(abi.encode(random, step)));
            uint256 i = random % 7;
            if (done[i]) continue;
            try resolution.settleVote(id, rounds[i], voters[i]) {}
            catch (bytes memory reason) {
                bytes4 error = bytes4(reason);
                if (error == BlinkResolution.AlreadySettled.selector) { done[i] = true; --remaining; }
                else require(error == BlinkResolution.LosersPending.selector, "unexpected settlement failure");
            }
            _assertJurorsFunded();
        }
        _noOpenVotes();
        eq(jurors.stakeAt(j1, clock.now_()), 54e18);
        eq(jurors.stakeAt(j2, clock.now_()), 285e17);
        eq(jurors.stakeAt(j3, clock.now_()), 7e18);
        eq(stakeToken.balanceOf(j1), j1Before + 35e17); // the whole level-0 pool: j1 is its only coherent voter
        eq(stakeToken.balanceOf(treasury), treasuryBefore + 7e18); // rounds 2 and 3: level 1 never got a deciding round
        eq(jurors.undistributedSlashed(), 0);
        eq(registry.creditOf(j1, Role.JUROR), 20);
    }

    function test_timeoutCancelsAMarketWhoseCreationChallengeWasUpheld() public {
        uint256 id = _creation(); uint256 before = shares.balanceOf(challenger);
        _majority(id, 0); // upheld
        uint256 creatorBefore = shares.balanceOf(creator);
        vm.prank(creator); resolution.appeal(id, uint8(Outcome.YES));
        _timeout();
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.CANCELLED));
        // The appeal bond and the creation bond, each less the jurors' cut, and the challenge bond back.
        eq(shares.balanceOf(challenger), before + BOND + 2 * BOND * 8000 / 10000 + BOND * 8000 / 10000);
        eq(shares.balanceOf(creator), creatorBefore - 2 * BOND);
        eq(registry.roleStake(creator, Role.CREATOR), 90 * ONE);
        eq(markets.openPayoutTotal(), 0);
        eq(shares.balanceOf(address(resolution)), 0);
        resolution.settleVote(id, 0, j3); resolution.settleVote(id, 0, j1); resolution.settleVote(id, 0, j2);
        _noOpenVotes();
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.finalizeTimeout(marketId);
    }

    function test_timeoutSettlesARejectedCreationChallengeAndReopensTheMarket() public {
        uint256 creatorBefore = shares.balanceOf(creator); // already holds the creation bond in markets
        uint256 id = _creation(); uint256 challengerBefore = shares.balanceOf(challenger);
        _commit(id, 0, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id); // rejected
        address appellant = _role("appellant", Role.CHALLENGER);
        uint256 appellantBefore = shares.balanceOf(appellant);
        vm.prank(appellant); resolution.appeal(id, uint8(1));
        vm.warp(markets.getMarket(marketId).hardDeadline);
        vm.expectEmit(true, false, false, true);
        emit DisputeFinalized(id, 0);
        resolution.finalizeTimeout(marketId);
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.OPEN));
        // The creator wins the challenge bonds; the creation bond stays with the reopened market.
        eq(shares.balanceOf(creator), creatorBefore + 3 * BOND * 8000 / 10000);
        eq(shares.balanceOf(challenger), challengerBefore);
        eq(shares.balanceOf(appellant), appellantBefore - 2 * BOND);
        eq(registry.roleStake(challenger, Role.CHALLENGER), 90 * ONE);
        eq(registry.roleStake(appellant, Role.CHALLENGER), 90 * ONE);
        require(markets.openPayoutTotal() != 0, "the reopened market keeps its capacity");
        eq(shares.balanceOf(address(resolution)), 0);
        resolution.settleVote(id, 0, j1);
        _noOpenVotes();
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); resolution.finalizeTimeout(marketId);
    }

    function test_timeoutReportsTheCappedTreasurySlash() public {
        uint256 id = _result(); _commit(id, 0, j3, 0);
        vm.prank(address(resolution)); jurors.slash(j3, 99e17, treasury);
        _timeout();
        vm.expectEmit(true, true, true, true);
        emit VoteSettled(id, 0, j3, 1e17, 0);
        resolution.settleVote(id, 0, j3);
    }

    // An appeal must leave appealSeconds to settle its round: otherwise the appealed result can stand at the
    // hard deadline only because no block was left for settleRound.
    function test_appealMustLeaveASettlementMarginBeforeTheHardDeadline() public {
        uint256 id = _result();
        uint256 deadline = markets.getMarket(marketId).hardDeadline;
        Params memory p = registry.params();
        uint256 boundary = deadline - p.commitSeconds - p.revealSeconds - p.appealSeconds;
        // A late restart puts the decided round's appeal window across the boundary.
        vm.warp(boundary - 2 hours - 30 minutes);
        resolution.settleRound(id);
        _majority(id, 1);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        require(clock.now_() < boundary && boundary < r.appealEnd, "boundary outside the appeal window");

        vm.warp(boundary);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));

        vm.warp(boundary - 1);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        (, IBlinkResolution.Round memory appealed) = resolution.getDispute(id);
        eq(appealed.revealEnd, deadline - p.appealSeconds - 1);
        // The keeper still has the whole margin to settle the appeal round.
        vm.warp(deadline - 1);
        resolution.settleRound(id);
    }

    function test_invalidChoiceCannotFinalizeBeforeHardDeadline() public {
        uint256 id = _result(); _commit(id, 0, j1, 3);
        vm.warp(clock.now_() + 1 hours);
        vm.expectRevert(bytes4(keccak256("InvalidChoice()"))); _reveal(id, j1, 3);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        resolution.settleVote(id, 0, j1);
        eq(jurors.stakeAt(j1, clock.now_()), 54e18);
        eq(uint256(markets.getMarket(marketId).state), uint256(MarketState.DISPUTED));
        vm.warp(markets.getMarket(marketId).hardDeadline); resolution.finalizeTimeout(marketId);
        eq(uint256(markets.getMarket(marketId).finalOutcome), uint256(Outcome.INVALID));
    }

    function test_commitRevealBoundariesAndReplayProtection() public {
        uint256 id = _result();
        vm.expectRevert(BlinkResolution.InvalidVote.selector);
        vm.prank(j1); resolution.commitVote(id, bytes32(0));
        _commit(id, 0, j1, 1);
        vm.expectRevert(BlinkResolution.InvalidVote.selector); _commit(id, 0, j1, 1);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 1 hours);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); _commit(id, 0, j2, 1);
        vm.expectRevert(BlinkResolution.InvalidVote.selector);
        vm.prank(j1); resolution.revealVote(id, 1, keccak256("wrong"));
        vm.expectRevert(BlinkResolution.InvalidVote.selector); _reveal(id, j1, 0);
        vm.expectRevert(bytes4(keccak256("InvalidChoice()"))); _reveal(id, j1, 3);
        _reveal(id, j1, 1);
        vm.expectRevert(BlinkResolution.InvalidVote.selector); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 1 hours);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); _reveal(id, j2, 1);
        resolution.settleRound(id);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleRound(id);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector); resolution.finalizeDispute(id);
        vm.warp(clock.now_() + 1 hours);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        resolution.finalizeDispute(id);
        vm.expectRevert(BlinkResolution.InvalidState.selector); resolution.finalizeDispute(id);
    }

    function test_rewardUsesActualCappedSlash() public {
        uint256 id = _result(); _majority(id, 0);
        vm.prank(address(resolution)); jurors.slash(j3, 99e17, treasury);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        resolution.settleVote(id, 0, j3);
        eq(jurors.undistributedSlashed(), 1e17);
        uint256 before = stakeToken.balanceOf(j1); resolution.settleVote(id, 0, j1);
        eq(stakeToken.balanceOf(j1), before + uint256(1e17) * 60 / 90);
    }

    function test_openVoteBlocksWithdrawalUntilExactlyOneUnlock() public {
        uint256 id = _result(); _commit(id, 0, j3, 0); _commit(id, 0, j1, 1);
        vm.prank(j3); jurors.requestUnstake(10e18);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j3, 0); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 2 days);
        vm.expectRevert(BlinkJurors.OpenVotes.selector);
        vm.prank(j3); jurors.withdrawUnstaked();
        resolution.settleRound(id); resolution.finalizeDispute(id); resolution.settleVote(id, 0, j3);
        uint256 before = stakeToken.balanceOf(j3);
        vm.prank(j3); jurors.withdrawUnstaked();
        eq(stakeToken.balanceOf(j3), before + 95e17);
        eq(jurors.openVotes(j3), 0);
    }

    function test_finalRoundAloneAwardsJurorCredit() public {
        uint256 id = _result(); _majority(id, 0);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _majority(id, 1);
        eq(registry.creditOf(j1, Role.JUROR), 0);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        resolution.settleVote(id, 0, j3);
        resolution.settleVote(id, 0, j1);
        eq(registry.creditOf(j1, Role.JUROR), 0);
        resolution.settleVote(id, 1, j3);
        resolution.settleVote(id, 1, j1);
        eq(registry.creditOf(j1, Role.JUROR), 20);
        vm.expectRevert(BlinkResolution.AlreadySettled.selector); resolution.settleVote(id, 1, j1);
    }

    function test_appellantWinningBondsAndPrizesSplitProRata() public {
        uint256 id = _result(); _majority(id, 0);
        address appellant = _role("appellant", Role.PROPOSER);
        vm.prank(appellant); resolution.appeal(id, uint8(Outcome.YES));
        _commit(id, 1, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        uint256 beforeProposer = shares.balanceOf(proposer);
        uint256 beforeAppellant = shares.balanceOf(appellant);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        uint256 prize = BOND * 8000 / 10000;
        eq(shares.balanceOf(proposer), beforeProposer + BOND + prize / 3);
        eq(shares.balanceOf(appellant), beforeAppellant + 2 * BOND + prize - prize / 3);
        eq(shares.balanceOf(address(resolution)), 0);
        require(resolution.bountyWinner(marketId) == proposer, "proposer bounty");
    }

    function test_timeoutForfeitsAnOpenChallengerSideAppeal() public {
        uint256 id = _result();
        uint256 proposerBefore = shares.balanceOf(proposer);
        _commit(id, 0, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        address appellant = _role("appellant", Role.CHALLENGER);
        uint256 before = shares.balanceOf(appellant);
        vm.prank(appellant); resolution.appeal(id, uint8(Outcome.NO));
        eq(shares.balanceOf(appellant), before - 2 * BOND);
        _timeout();
        _assertFinal(Outcome.YES);
        eq(shares.balanceOf(appellant), before - 2 * BOND);
        eq(shares.balanceOf(proposer), proposerBefore + BOND + 3 * BOND * 8000 / 10000);
        eq(shares.balanceOf(address(resolution)), 0);
        eq(jurors.rewardsOwed(), 3 * BOND * 2000 / 10000);
        vm.prank(appellant); registry.requestRoleExit(Role.CHALLENGER);
        vm.warp(clock.now_() + 1 days);
        vm.prank(appellant); registry.withdrawRole(Role.CHALLENGER);
    }

    function test_repeatedAppealPosterGetsOneRolePenalty() public {
        uint256 id = _result(); _majority(id, 0);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _majority(id, 1);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        _majority(id, 2);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        eq(registry.roleStake(proposer, Role.PROPOSER), 90 * ONE);
        vm.prank(proposer); registry.requestRoleExit(Role.PROPOSER);
        vm.warp(clock.now_() + 1 days);
        vm.prank(proposer); registry.withdrawRole(Role.PROPOSER);
    }

    function test_originalPartyCannotAppealOnOppositeSide() public {
        uint256 id = _result();
        _commit(id, 0, j1, 0);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 0);
        vm.warp(clock.now_() + 1 hours); resolution.settleRound(id);
        vm.prank(proposer); registry.joinRole(Role.CHALLENGER, 100 * ONE);
        vm.expectRevert(BlinkResolution.SelfChallenge.selector);
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.NO));
    }

    function test_creatorWithoutProposerAppealsOnCreatorRole() public {
        require(!registry.hasRole(creator, Role.PROPOSER), "creator is proposer");
        uint256 id = _creation(); _majority(id, 0);
        vm.prank(creator); registry.requestRoleExit(Role.CREATOR);
        require(!registry.hasRole(creator, Role.CREATOR), "role exiting");
        uint256 before = shares.balanceOf(creator);
        vm.expectEmit(true, true, false, true);
        emit BlinkRegistry.RoleLocked(creator, Role.CREATOR, 2);
        vm.prank(creator); resolution.appeal(id, uint8(Outcome.YES));
        eq(shares.balanceOf(creator), before - 2 * BOND);
        _majority(id, 1);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        eq(registry.roleStake(creator, Role.CREATOR), 90 * ONE);
        eq(registry.roleStake(creator, Role.PROPOSER), 0);
        eq(shares.balanceOf(address(resolution)), 0);
        vm.warp(clock.now_() + 1 days);
        vm.prank(creator); registry.withdrawRole(Role.CREATOR);
    }

    function test_newCreationAppellantNeedsCreatorRole() public {
        uint256 id = _creation(); _majority(id, 0);
        address entrant = _role("creation-appellant", Role.PROPOSER);
        vm.expectRevert(BlinkResolution.MissingRole.selector);
        vm.prank(entrant); resolution.appeal(id, uint8(0));
        vm.prank(entrant); registry.joinRole(Role.CREATOR, 100 * ONE);
        vm.expectEmit(true, true, false, true);
        emit BlinkRegistry.RoleLocked(entrant, Role.CREATOR, 1);
        vm.prank(entrant); resolution.appeal(id, uint8(0));
        vm.prank(entrant); registry.requestRoleExit(Role.CREATOR);
        _majority(id, 1);
        vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        eq(registry.roleStake(entrant, Role.CREATOR), 90 * ONE);
        eq(registry.roleStake(entrant, Role.PROPOSER), 100 * ONE);
        vm.warp(clock.now_() + 1 days);
        vm.prank(entrant); registry.withdrawRole(Role.CREATOR);
    }

    function test_withdrawnSnapshotStakeHasNoWeight() public {
        _setUp(10 minutes);
        _juror("reserve", 100e18);
        uint256 id = _result();
        vm.prank(j1); jurors.requestUnstake(60e18);
        vm.warp(clock.now_() + 10 minutes);
        vm.prank(j1); jurors.withdrawUnstaked();
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(jurors.stakeAt(j1, r.snapshotAt), 60e18);
        vm.expectRevert(BlinkResolution.NoWeight.selector); _commit(id, 0, j1, 1);
        eq(jurors.openVotes(j1), 0);
    }

    function test_slashedSinceSnapshotVotesWithReducedWeight() public {
        uint256 id = _result();
        vm.prank(address(resolution)); jurors.slash(j1, 20e18, address(jurors));
        _commit(id, 0, j1, 1);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(jurors.stakeAt(j1, r.snapshotAt), 60e18);
        eq(r.committedWeight, 40e18);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 1);
        (, r) = resolution.getDispute(id);
        eq(r.revealedWeight[1], 40e18);
    }

    function test_pendingUnstakeRemainsSlashableWeight() public {
        uint256 id = _result();
        vm.prank(j1); jurors.requestUnstake(20e18);
        _commit(id, 0, j1, 1);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(r.committedWeight, 60e18);
    }

    function test_partialWithdrawalReducesWeight() public {
        _setUp(10 minutes);
        uint256 id = _result();
        vm.prank(j1); jurors.requestUnstake(20e18);
        vm.warp(clock.now_() + 10 minutes);
        vm.prank(j1); jurors.withdrawUnstaked();
        _commit(id, 0, j1, 1);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(r.committedWeight, 40e18);
    }

    function test_addedStakeDoesNotIncreaseSnapshotWeight() public {
        uint256 id = _result();
        vm.prank(j1); jurors.stake(20e18);
        _commit(id, 0, j1, 1);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(id);
        eq(r.committedWeight, 60e18);
    }

    function test_roundEventsDistinguishAttemptFromAppealLevel() public {
        uint256 id = _result();
        vm.warp(clock.now_() + 2 hours);
        vm.expectEmit(true, true, false, true);
        emit RoundRestarted(id, 1, 0, uint64(clock.now_() - 1));
        resolution.settleRound(id);
        _commit(id, 1, j1, 1);
        vm.warp(clock.now_() + 1 hours); _reveal(id, j1, 1);
        vm.warp(clock.now_() + 1 hours);
        vm.expectEmit(true, true, false, true);
        emit RoundSettled(id, 1, 0, 1, clock.now_() + 1 hours);
        resolution.settleRound(id);
        vm.expectEmit(true, true, true, true);
        emit Appealed(id, 2, 1, proposer, 2 * BOND, uint8(Outcome.YES));
        vm.prank(proposer); resolution.appeal(id, uint8(Outcome.YES));
        vm.warp(clock.now_() + 2 hours);
        vm.expectEmit(true, true, false, true);
        emit RoundRestarted(id, 3, 1, uint64(clock.now_() - 1));
        resolution.settleRound(id);
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(id);
        eq(d.currentRound, 3); eq(d.appealRound, 1);
    }

    function _measureSettlement(uint256 count, bool reveal) internal returns (uint256 roundGas, uint256 voteGas) {
        _setUp(2 days);
        address[60] memory voters;
        for (uint256 i; i < voters.length; ++i) voters[i] = _juror(string(abi.encode("gas-juror", i)), 1e18);
        if (count == 1) voters[0] = j1;
        uint256 id = _result();
        for (uint256 i; i < count; ++i) _commit(id, 0, voters[i], 1);
        vm.warp(clock.now_() + 1 hours);
        if (reveal) {
            for (uint256 i; i < count; ++i) _reveal(id, voters[i], 1);
        }
        vm.warp(clock.now_() + 1 hours);
        uint256 before = gasleft();
        resolution.settleRound(id);
        roundGas = before - gasleft();
        if (reveal) {
            vm.warp(clock.now_() + 1 hours); resolution.finalizeDispute(id);
        }
        before = gasleft();
        resolution.settleVote(id, 0, voters[0]);
        voteGas = before - gasleft();
    }

    function _assertConstantSettlementGas(bool reveal) internal {
        (uint256 smallRound, uint256 smallVote) = _measureSettlement(1, reveal);
        (uint256 largeRound, uint256 largeVote) = _measureSettlement(60, reveal);
        emit log_named_uint("settleRound, 1 committer", smallRound);
        emit log_named_uint("settleRound, 60 committers", largeRound);
        emit log_named_uint("settleVote, 1 committer", smallVote);
        emit log_named_uint("settleVote, 60 committers", largeVote);
        require(largeRound <= smallRound + 5000, "settleRound grows with committers");
        require(largeVote <= smallVote + 5000, "settleVote grows with committers");
        // A vote's settlement may also move the juror's eligibility: crossing all three credit thresholds at once writes four
        // checkpoints, about 170,000 gas once. Neither bound depends on the number of committers.
        require(largeRound < 250_000 && largeVote < 350_000, "settlement gas bound");
    }

    function test_sixtyCommittersKeepDecisiveSettlementConstantGas() public {
        _assertConstantSettlementGas(true);
    }

    function test_sixtyCommittersKeepRestartSettlementConstantGas() public {
        _assertConstantSettlementGas(false);
    }
}
