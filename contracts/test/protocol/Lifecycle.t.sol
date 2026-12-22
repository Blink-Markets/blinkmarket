// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolBase, ONE, MICRO} from "./ProtocolBase.sol";
import {BlinkRegistry} from "../../src/protocol/BlinkRegistry.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {BlinkGovernor} from "../../src/protocol/BlinkGovernor.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {Params, Role, QuestionClass, MarketState, Outcome} from "../../src/protocol/BlinkTypes.sol";

// Shared real-generation fixture; all roles are joined by their registered actors.
abstract contract ProtocolScenario is ProtocolBase {
    uint256 internal constant MAKER_KEY = 0xA11CE;
    uint256 internal constant MAKER2_KEY = 0xB0B;
    bytes32 internal constant EVIDENCE = keccak256("protocol evidence");
    BlinkRegistry internal registry;
    BlinkJurors internal jurors;
    BlinkMarkets internal markets;
    BlinkResolution internal resolution;
    BlinkGovernor internal gov;
    Params internal p;
    address internal creator;
    address internal maker;
    address internal maker2;
    address internal taker;
    address internal proposer;
    address internal challenger;
    address internal j1;
    address internal j2;
    address internal keeper;
    bytes32 internal templateId;
    uint256 internal serial;

    function setUp() public virtual override {
        super.setUp();
        _setupGeneration(_params());
    }

    // The generation's parameters; a suite overrides this to change one.
    function _params() internal pure virtual returns (Params memory) {
        return defaultParams();
    }

    function _fundIdentity(address who) internal virtual { claimAs(who); }

    function _identity(address who) internal {
        _fundIdentity(who);
        approveSharesAs(who, address(registry));
        approveSharesAs(who, address(markets));
        approveSharesAs(who, address(resolution));
        vm.prank(who); registry.register();
    }

    function _role(address who, Role role) internal returns (address) {
        _identity(who);
        vm.prank(who); registry.joinRole(role, p.minRoleStake);
        return who;
    }

    function _setupGeneration(Params memory params) internal {
        p = params;
        gov = new BlinkGovernor(token, 1 days, 3 days, 10e18, 4, 2 days);
        (registry, jurors, markets, resolution) = deployGeneration(p, address(0));
        creator = _role(actor("lifecycle creator"), Role.CREATOR);
        maker = _role(vm.addr(MAKER_KEY), Role.MAKER);
        maker2 = _role(vm.addr(MAKER2_KEY), Role.MAKER);
        taker = _role(actor("lifecycle taker"), Role.TAKER);
        proposer = _role(actor("lifecycle proposer"), Role.PROPOSER);
        challenger = _role(actor("lifecycle challenger"), Role.CHALLENGER);
        j1 = actor("lifecycle juror 1");
        j2 = actor("lifecycle juror 2");
        _identity(j1); _identity(j2);
        keeper = actor("keeper");
        _identity(keeper);
        vm.startPrank(j1);
        stakeToken.approve(address(jurors), type(uint256).max);
        jurors.stake(510e18);
        vm.stopPrank();
        vm.startPrank(j2);
        stakeToken.approve(address(jurors), type(uint256).max);
        jurors.stake(490e18);
        vm.stopPrank();
        vm.prank(maker); markets.depositMaker(300 * ONE);
        vm.prank(maker2); markets.depositMaker(300 * ONE);
        vm.prank(creator);
        templateId = markets.registerTemplate(QuestionClass.A_COMPUTABLE, EVIDENCE, "fixture://template");
        vm.warp(clock.now_() + 1);
    }

    function _create(uint64 pairs) internal returns (uint256 id) {
        uint64 now_ = clock.now_();
        vm.prank(creator);
        id = markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256(abi.encode(++serial)),
            "fixture://spec", false, now_ + 1 days, now_ + 2 days, now_ + 4 days, pairs));
    }

    function _open(uint256 id) internal {
        uint64 at = markets.getMarket(id).openAt;
        if (clock.now_() < at) vm.warp(at);
        vm.prank(keeper); markets.open(id);
    }

    function _quote(uint256 id, uint256 key, address buyer, uint8 side, uint64 qty)
        internal returns (IBlinkMarkets.Quote memory q, bytes memory signature)
    {
        return _quoteAt(id, key, buyer, side, qty, 5000);
    }

    function _quoteAt(uint256 id, uint256 key, address buyer, uint8 side, uint64 qty, uint16 price)
        internal returns (IBlinkMarkets.Quote memory q, bytes memory signature)
    {
        address seller = vm.addr(key);
        q = IBlinkMarkets.Quote(id, markets.getMarket(id).specHash, seller, buyer, side, qty, price,
            clock.now_(), clock.now_() + 30, ++serial, markets.makerEpoch(seller));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, markets.hashQuote(q));
        signature = abi.encodePacked(r, s, v);
    }

    function _fill(uint256 id, uint256 key, address buyer, uint8 side, uint64 qty) internal {
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _quote(id, key, buyer, side, qty);
        vm.prank(buyer); markets.fillQuote(q, sig);
    }

    function _propose(uint256 id) internal {
        vm.warp(markets.getMarket(id).closeAt);
        vm.prank(proposer); resolution.propose(id, Outcome.YES, EVIDENCE, "fixture://evidence");
    }

    function _unchallenged(uint256 id) internal {
        _propose(id);
        vm.warp(clock.now_() + p.resultChallengeWindow[0]);
        vm.prank(keeper); resolution.finalizeUnchallenged(id);
    }

    function _resultDispute(uint256 id) internal returns (uint256 dispute) {
        _open(id); _propose(id);
        vm.prank(challenger); dispute = resolution.challengeResult(id, Outcome.NO, EVIDENCE);
    }

    function _commit(uint256 dispute, address who, uint8 choice) internal {
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        vm.prank(who);
        resolution.commitVote(dispute, keccak256(abi.encode(dispute, d.currentRound, who, choice, EVIDENCE)));
    }

    function _round(uint256 dispute, uint8 choice1, uint8 choice2) internal {
        _commit(dispute, j1, choice1); _commit(dispute, j2, choice2);
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.commitEnd);
        vm.prank(j1); resolution.revealVote(dispute, choice1, EVIDENCE);
        vm.prank(j2); resolution.revealVote(dispute, choice2, EVIDENCE);
        vm.warp(r.revealEnd);
        vm.prank(keeper); resolution.settleRound(dispute);
    }

    function _finalize(uint256 dispute) internal {
        (, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        vm.warp(r.appealEnd);
        vm.prank(keeper); resolution.finalizeDispute(dispute);
    }

    function _creatorFinal(uint256 id, Outcome outcome, uint256 before, uint256 expectedCredit, uint256 expectedCount) internal {
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        eq(uint256(m.state), uint256(MarketState.FINAL));
        eq(uint256(m.finalOutcome), uint256(outcome));
        eq(m.creationBond, 0);
        eq(shares.balanceOf(creator) - before, uint256(m.maxPairs) * ONE * p.creationBondBps / 10000);
        eq(markets.openPayoutTotal(), 0);
        eq(markets.openPayoutByCreator(creator), 0);
        eq(markets.finalizedCount(), expectedCount);
        eq(registry.creditOf(creator, Role.CREATOR), expectedCredit);
        vm.prank(creator); registry.requestRoleExit(Role.CREATOR);
        vm.warp(clock.now_() + p.roleExitCooldown);
        vm.prank(creator); registry.withdrawRole(Role.CREATOR);
        vm.expectRevert(BlinkResolution.InvalidState.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        eq(markets.finalizedCount(), expectedCount);
    }
}

contract LifecycleTest is ProtocolScenario {
    function test_normalPath() public {
        uint256 id = _create(100); _open(id);
        _fill(id, MAKER_KEY, taker, 0, 10);
        _fill(id, MAKER2_KEY, taker, 1, 10);
        _unchallenged(id);
        vm.prank(keeper); markets.distributeFees(id);
        vm.prank(taker); markets.redeem(id);
        vm.prank(maker); markets.redeem(id);
        vm.prank(maker2); markets.redeem(id);
        uint256 free = markets.makerFree(maker);
        vm.prank(maker); markets.withdrawMaker(free);
        free = markets.makerFree(maker2);
        vm.prank(maker2); markets.withdrawMaker(free);
        vm.warp(clock.now_() + 7 days);
        vm.prank(j1); jurors.claimRewards();
        vm.prank(j2); jurors.claimRewards();
        // Every identity starts with 2,000 shares: 1,000 of collateral and 1,000 to stake.
        eq(shares.balanceOf(creator), 1_890_037_500 * MICRO);
        eq(shares.balanceOf(maker), 1_884_975_000 * MICRO); // pays 5 * ONE and a 25_000 * MICRO maker fee
        eq(shares.balanceOf(maker2), 1_894_975_000 * MICRO);
        eq(shares.balanceOf(taker), 1_889_900_000 * MICRO);
        eq(shares.balanceOf(proposer), 1_890_021_375 * MICRO);
        eq(shares.balanceOf(challenger), 1_890 * ONE);
        eq(shares.balanceOf(keeper), 1_990_001_125 * MICRO);
        eq(shares.balanceOf(treasury), 90_045_000 * MICRO);
        eq(shares.balanceOf(address(registry)), 600 * ONE);
        eq(shares.balanceOf(address(markets)), 0);
        eq(shares.balanceOf(address(resolution)), 0);
        eq(markets.getMarket(id).escrowMicros, 0);
        uint256 total = shares.balanceOf(creator) + shares.balanceOf(maker) + shares.balanceOf(maker2)
            + shares.balanceOf(taker) + shares.balanceOf(proposer) + shares.balanceOf(challenger)
            + shares.balanceOf(j1) + shares.balanceOf(j2) + shares.balanceOf(keeper)
            + shares.balanceOf(treasury) + shares.balanceOf(address(registry)) + shares.balanceOf(address(jurors));
        eq(total, 9 * 2_000 * ONE);
        eq(total + shares.balanceOf(vault.BURN()), shares.totalSupply()); // the vault's seed is the only other share
        // The 45,000-micro stream splits 51/49; rate and claim flooring retain two base units, one from each juror.
        eq(shares.balanceOf(j1), 1_480 * ONE + 22_950 * MICRO - 1); // 510 are staked
        eq(shares.balanceOf(j2), 1_500 * ONE + 22_050 * MICRO - 1); // 490 are staked
        eq(shares.balanceOf(address(jurors)), 1_000 * ONE + 2); // the stakes and the two units of dust
        eq(shares.balanceOf(address(jurors)), jurors.totalStaked() + jurors.rewardsOwed());
    }

    function test_disputeWithAppeal() public {
        uint256 id = _create(100);
        uint256 dispute = _resultDispute(id);
        _round(dispute, 1, 1);
        vm.prank(proposer); resolution.appeal(dispute, uint8(Outcome.YES));
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        eq(d.currentRound, 1); eq(d.appealRound, 1); eq(d.lastBond, 10 * ONE);
        _round(dispute, 0, 0); _finalize(dispute);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j1);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j2);
        vm.prank(keeper); resolution.settleVote(dispute, 1, j1);
        vm.prank(keeper); resolution.settleVote(dispute, 1, j2);
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.YES));
        eq(jurors.openVotes(j1) + jurors.openVotes(j2), 0);
        eq(shares.balanceOf(address(resolution)), 0);
        eq(registry.creditOf(j1, Role.JUROR), 1);
        vm.prank(proposer); registry.requestRoleExit(Role.PROPOSER);
        vm.prank(challenger); registry.requestRoleExit(Role.CHALLENGER);
        vm.warp(clock.now_() + 7 days);
        vm.prank(j1); jurors.claimRewards(); vm.prank(j2); jurors.claimRewards();
        vm.prank(proposer); registry.withdrawRole(Role.PROPOSER);
        vm.prank(challenger); registry.withdrawRole(Role.CHALLENGER);
    }

    function test_creationChallengeUpheld() public {
        uint256 id = _create(100);
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        _round(dispute, 1, 1); _finalize(dispute);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j1);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j2);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.CANCELLED));
        eq(markets.openPayoutTotal(), 0); eq(markets.finalizedCount(), 0);
        eq(markets.getMarket(id).creationBond, 0);
        vm.prank(creator); registry.requestRoleExit(Role.CREATOR);
        vm.warp(clock.now_() + 7 days);
        vm.prank(j1); jurors.claimRewards(); vm.prank(j2); jurors.claimRewards();
        vm.prank(creator); registry.withdrawRole(Role.CREATOR);
    }

    function test_timeoutInvalid() public {
        uint256 id = _create(100); _open(id);
        _fill(id, MAKER_KEY, taker, 0, 10);
        vm.warp(markets.getMarket(id).hardDeadline - 1);
        vm.expectRevert(BlinkResolution.DeadlineViolation.selector);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        vm.warp(markets.getMarket(id).hardDeadline);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        uint256 before = shares.balanceOf(taker);
        vm.prank(taker); markets.redeem(id);
        eq(shares.balanceOf(taker) - before, 5 * ONE);
        vm.prank(maker); markets.redeem(id);
        eq(markets.getMarket(id).escrowMicros, 0);
        eq(uint256(markets.getMarket(id).finalOutcome), uint256(Outcome.INVALID));
    }

    function test_creatorFinalAfterCreationDisputeTimeout() public {
        uint256 id = _create(100);
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        _commit(dispute, j1, 1);
        uint256 before = shares.balanceOf(creator);
        vm.warp(markets.getMarket(id).hardDeadline);
        vm.prank(keeper); resolution.finalizeTimeout(id);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j1);
        eq(jurors.openVotes(j1), 0);
        _creatorFinal(id, Outcome.INVALID, before, 0, 0); // never opened, so no fees: not counted
        vm.prank(challenger); registry.requestRoleExit(Role.CHALLENGER);
        vm.warp(clock.now_() + p.roleExitCooldown);
        vm.prank(challenger); registry.withdrawRole(Role.CHALLENGER);
    }

    function test_creatorFinalAfterRejectedCreationDispute() public {
        uint256 id = _create(100);
        vm.prank(challenger); uint256 dispute = resolution.challengeCreation(id, 1, EVIDENCE);
        _round(dispute, 0, 0); _finalize(dispute);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j1);
        vm.prank(keeper); resolution.settleVote(dispute, 0, j2);
        eq(uint256(markets.getMarket(id).state), uint256(MarketState.OPEN));
        _fill(id, MAKER_KEY, taker, 0, 100); // fees 750_000 * MICRO x 200 reach the maxPayout cap: one unit, plus one for the survived challenge
        uint256 before = shares.balanceOf(creator);
        _unchallenged(id);
        _creatorFinal(id, Outcome.YES, before, 2, 1);
    }

    function test_generationTwoImportsCredit() public {
        uint256 id = _create(200); _open(id);
        _fill(id, MAKER_KEY, taker, 0, 100); _fill(id, MAKER_KEY, taker, 1, 100); // 1_500_000 * MICRO of fees reach the 200 * ONE cap
        _unchallenged(id);
        (BlinkRegistry next,,,) = deployGeneration(p, address(registry));
        fundPlatformToken(creator); // the governor counts votes in the platform token
        vm.prank(creator); token.delegate(creator);
        vm.warp(clock.now_() + 1);
        address[] memory targets = new address[](1); targets[0] = address(gov);
        uint256[] memory values = new uint256[](1);
        bytes[] memory calls = new bytes[](1); calls[0] = abi.encodeCall(gov.adoptSuccessor, (address(next)));
        vm.prank(creator); uint256 proposal = gov.propose(targets, values, calls, "adopt real generation two");
        vm.warp(gov.proposalSnapshot(proposal) + 1);
        vm.prank(creator); gov.castVote(proposal, 1);
        vm.warp(gov.proposalDeadline(proposal) + 1);
        vm.prank(keeper); gov.execute(targets, values, calls, keccak256("adopt real generation two"));
        require(gov.successor() == address(0), "adoption delay");
        vm.warp(gov.successorEffectiveAt());
        require(gov.successor() == address(next), "governance adopted real registry");
        uint256 before = shares.balanceOf(creator);
        vm.prank(creator); next.register();
        vm.prank(creator); next.importCredit();
        eq(shares.balanceOf(creator), before);
        eq(next.creditOf(creator, Role.CREATOR), registry.creditOf(creator, Role.CREATOR) * p.importDiscountBps / 10000);
        eq(next.creditOf(creator, Role.CREATOR), 1);
        vm.expectRevert(BlinkRegistry.AlreadyImported.selector);
        vm.prank(creator); next.importCredit();
    }
}
