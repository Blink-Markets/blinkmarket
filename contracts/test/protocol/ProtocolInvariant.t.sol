// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ONE, MICRO} from "./ProtocolBase.sol";
import {ProtocolScenario} from "./Lifecycle.t.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {IBlinkResolution} from "../../src/protocol/interfaces/IBlinkResolution.sol";
import {Params, Role, MarketState, Outcome} from "../../src/protocol/BlinkTypes.sol";

contract ProtocolHandler is ProtocolScenario {
    uint256 public count;
    uint256 public successfulCreates;
    uint256 public successfulUnstakes;
    mapping(uint256 => uint256) public escrow;
    mapping(uint256 => uint256) public fees;
    mapping(uint256 => uint256) public creationBonds;
    // The creator's keeper-reward escrow, until the call that ends the market is paid it.
    mapping(uint256 => uint256) public keeperEscrow;
    mapping(uint256 => uint256) public resolutionBonds;
    mapping(address => uint256) public free;
    mapping(uint256 => mapping(address => uint256)) public yes;
    mapping(uint256 => mapping(address => uint256)) public no;
    mapping(uint256 => uint256) public disputeOf;
    mapping(uint256 => bool) public creationDispute;
    mapping(uint256 => mapping(uint256 => mapping(address => bool))) public committed;
    mapping(uint256 => mapping(uint256 => mapping(address => bool))) public revealed;
    mapping(uint256 => mapping(uint256 => mapping(address => uint8))) public choices;
    mapping(uint256 => uint256) public challengeEnd;
    uint256 public appeals;
    uint256 public redemptions;
    uint256 public voteSettlements;
    mapping(uint256 => uint256) public finalizedAt;
    mapping(uint256 => mapping(address => uint256)) public cost;
    mapping(uint256 => bool) public redemptionStarted;
    mapping(uint256 => Outcome) public proposed;
    // The markets a call finalized from the hard deadline on, as an unchallenged proposal.
    mapping(uint256 => bool) public lateUnchallenged;
    uint256 public lateFinalizations;
    bool public securityViolation;
    uint256 public notifications;

    function _params() internal pure override returns (Params memory q) {
        q = defaultParams();
        q.keeperReward = 100_000 * MICRO;
    }

    function setUp() public override {
        super.setUp();
        free[maker] = 300 * ONE; free[maker2] = 300 * ONE;
        create(99);
        _open(1);
        fill(0, 0, 0, 9);
        fill(0, 1, 1, 9);
    }

    function create(uint64 rawPairs) public {
        if (count == 2 || !registry.hasRole(creator, Role.CREATOR)) return;
        uint64 pairs = rawPairs % 300 + 1;
        uint64 now_ = clock.now_();
        uint256 payout = uint256(pairs) * ONE;
        uint256 bond = registry.bondFor(creator, Role.CREATOR, payout * p.creationBondBps / 10000);
        vm.prank(creator);
        try markets.createMarket(IBlinkMarkets.CreateArgs(templateId, keccak256(abi.encode(++serial)),
            "fixture://invariant", false, now_ + 1 days, now_ + 2 days, now_ + 4 days, pairs)) returns (uint256 id) {
            ++count; ++successfulCreates;
            creationBonds[id] = bond;
            keeperEscrow[id] = p.keeperReward;
            _checkSecurity();
        } catch (bytes memory reason) {
            require(bytes4(reason) == BlinkMarkets.SecurityBoundExceeded.selector, "unexpected create failure");
            require((markets.openPayoutTotal() + payout) * p.securityMultipleBps > jurors.attackCostMicros() * 10000,
                "security rejection without violation");
        }
    }

    function register(uint256 seed) external {
        address who = address(uint160(0xA000 + seed % 4));
        if (!registry.isRegistered(who)) _identity(who);
    }

    function stake(uint256 seed, uint96 amount) external {
        address who = seed % 2 == 0 ? j1 : j2;
        uint256 balance = stakeToken.balanceOf(who);
        if (balance == 0) return;
        vm.prank(who); jurors.stake(uint256(amount) % balance + 1);
    }

    function unstake(uint256 seed, uint96 amount) external {
        address who = seed % 2 == 0 ? j1 : j2;
        uint256 active = jurors.stakeAt(who, clock.now_());
        if (active == 0) return;
        vm.prank(who);
        try jurors.requestUnstake(uint256(amount) % active + 1) {
            ++successfulUnstakes; _checkSecurity();
        } catch (bytes memory reason) {
            require(bytes4(reason) == BlinkJurors.UnstakeBreaksSecurity.selector, "unexpected unstake failure");
        }
    }

    function withdraw(uint256 seed) external {
        address who = seed % 2 == 0 ? j1 : j2;
        (uint256 amount, uint256 at) = jurors.pendingUnstake(who);
        if (amount == 0 || clock.now_() < at || jurors.openVotes(who) != 0) return;
        vm.prank(who); jurors.withdrawUnstaked();
    }

    function fill(uint256 seed, uint256 seller, uint8 side, uint64 rawQty) public {
        uint256 id = seed % count + 1;
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.OPEN || clock.now_() < m.openAt || clock.now_() + 30 >= m.closeAt) return;
        address who = seller % 2 == 0 ? maker : maker2;
        uint64 qty = rawQty % 10 + 1;
        if (m.totalMintedPairs + qty > m.maxPairs) return;
        uint16 price = uint16(1000 + seed % 8001);
        uint256 notional = uint256(qty) * ONE;
        uint256 takerCost = uint256(qty) * price * ONE / 10_000;
        if (free[who] < notional - takerCost + notional * p.feeBps * p.makerFeeShareBps / 100_000_000) return;
        (IBlinkMarkets.Quote memory q, bytes memory sig) =
            _quoteAt(id, seller % 2 == 0 ? MAKER_KEY : MAKER2_KEY, taker, side % 2, qty, price);
        vm.prank(taker); markets.fillQuote(q, sig);
        escrow[id] += notional;
        _book(id, who, takerCost, notional);
        if (side % 2 == 0) { yes[id][taker] += qty; no[id][who] += qty; }
        else { no[id][taker] += qty; yes[id][who] += qty; }
    }

    function _book(uint256 id, address who, uint256 takerCost, uint256 notional) internal {
        uint256 takerFee = takerCost * p.feeBps / 10000;
        if (takerFee < p.minTakerFee) takerFee = p.minTakerFee;
        uint256 makerFee = notional * p.feeBps * p.makerFeeShareBps / 100_000_000;
        fees[id] += takerFee + makerFee;
        free[who] -= notional - takerCost + makerFee;
        cost[id][taker] += takerCost;
        cost[id][who] += notional - takerCost;
    }

    function _checkSecurity() private {
        if (markets.openPayoutTotal() * p.securityMultipleBps > jurors.attackCostMicros() * 10000) securityViolation = true;
        require(!securityViolation, "successful call broke security bound");
    }

    // Each call advances one public protocol phase, preserving random interleaving across the two markets.
    function progress(uint256 seed, uint8 action) public {
        uint256 id = seed % count + 1;
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state == MarketState.FINAL || m.state == MarketState.CANCELLED) return;
        if (clock.now_() >= m.hardDeadline) { _timeout(id); return; }
        if (m.state == MarketState.PENDING && !m.creationChallenged) {
            if (action % 4 == 0 && clock.now_() < m.openAt && registry.hasRole(challenger, Role.CHALLENGER)) {
                uint256 bond = registry.bondFor(challenger, Role.CHALLENGER, markets.maxPayout(id) * p.challengeBondBps / 10000);
                vm.prank(challenger); disputeOf[id] = resolution.challengeCreation(id, 1, EVIDENCE);
                creationDispute[id] = true; resolutionBonds[id] += bond;
            } else _open(id);
        } else if (m.state == MarketState.OPEN) {
            if (!registry.hasRole(proposer, Role.PROPOSER) || clock.now_() >= m.proposalDeadline) return;
            if (clock.now_() < m.closeAt) vm.warp(m.closeAt);
            uint256 bond = registry.bondFor(proposer, Role.PROPOSER, markets.maxPayout(id) * p.proposerBondBps / 10000);
            proposed[id] = Outcome(action % 3);
            vm.prank(proposer); resolution.propose(id, proposed[id], EVIDENCE, "fixture://evidence");
            resolutionBonds[id] += bond;
            uint256 window = p.resultChallengeWindow[0];
            uint256 reduction = registry.creditOf(proposer, Role.PROPOSER) * p.challengeWindowStepSeconds;
            window = reduction >= window - p.minResultChallengeWindow[0] ? p.minResultChallengeWindow[0] : window - reduction;
            challengeEnd[id] = clock.now_() + window;
        } else if (m.state == MarketState.PROPOSED) {
            if (clock.now_() < challengeEnd[id] && action % 3 != 0 && registry.hasRole(challenger, Role.CHALLENGER)) {
                uint256 bond = registry.bondFor(challenger, Role.CHALLENGER, markets.maxPayout(id) * p.challengeBondBps / 10000);
                vm.prank(challenger); disputeOf[id] = resolution.challengeResult(id, Outcome((uint8(proposed[id]) + 1) % 3), EVIDENCE);
                resolutionBonds[id] += bond;
            } else {
                if (clock.now_() < challengeEnd[id]) vm.warp(challengeEnd[id]);
                if (clock.now_() >= m.hardDeadline) { _timeout(id); return; }
                uint256 keeperBefore = shares.balanceOf(address(this));
                resolution.finalizeUnchallenged(id); _paidOnce(id, keeperBefore); _recordFinal(id);
            }
        } else _arbitrate(id, action);
    }

    function _arbitrate(uint256 id, uint8 action) private {
        uint256 dispute = disputeOf[id];
        (IBlinkResolution.Dispute memory d, IBlinkResolution.Round memory r) = resolution.getDispute(dispute);
        if (r.settled) {
            if (clock.now_() < r.appealEnd && action % 3 == 0 && d.appealRound + 1 < p.maxRounds
                && uint256(clock.now_()) + p.commitSeconds + p.revealSeconds + p.appealSeconds
                    < markets.getMarket(id).hardDeadline) {
                // the proposer (or creator) and the challenger each back their own answer, when it is not leading
                address first = creationDispute[id] ? creator : proposer;
                uint8 firstBacks = creationDispute[id] ? 0 : uint8(proposed[id]);
                uint8 secondBacks = creationDispute[id] ? 1 : (firstBacks + 1) % 3;
                address appellant = r.leadingChoice != firstBacks ? first : challenger;
                uint8 backs = r.leadingChoice != firstBacks ? firstBacks : secondBacks;
                vm.prank(appellant); resolution.appeal(dispute, backs); ++appeals;
                resolutionBonds[id] += d.lastBond * 2;
            } else {
                if (clock.now_() < r.appealEnd) vm.warp(r.appealEnd);
                if (clock.now_() >= markets.getMarket(id).hardDeadline) { _timeout(id); return; }
                uint256 keeperBefore = shares.balanceOf(address(this));
                resolution.finalizeDispute(dispute); resolutionBonds[id] = 0;
                if (creationDispute[id]) {
                    if (r.leadingChoice == 1) { creationBonds[id] = 0; _paidOnce(id, keeperBefore); }
                    else require(shares.balanceOf(address(this)) == keeperBefore, "a reopened market pays no keeper");
                    disputeOf[id] = 0; creationDispute[id] = false;
                } else { _paidOnce(id, keeperBefore); _recordFinal(id); }
            }
        } else if (clock.now_() < r.commitEnd) {
            address who = action % 2 == 0 ? j1 : j2;
            if (!committed[dispute][d.currentRound][who]
                && r.revealEnd <= markets.getMarket(id).hardDeadline
                && jurors.stakeAt(who, r.snapshotAt) != 0 && jurors.slashableStake(who) != 0
                && registry.creditOf(who, Role.JUROR) >= r.creditThreshold
                && (r.creditThreshold == 0 || jurors.eligibleAt(who, r.level, r.snapshotAt))) {
                uint8 choice = (action / 2) % (creationDispute[id] ? 2 : 3);
                _commit(dispute, who, choice);
                committed[dispute][d.currentRound][who] = true;
                choices[dispute][d.currentRound][who] = choice;
            } else vm.warp(r.commitEnd);
        } else if (clock.now_() < r.revealEnd) {
            address who = action % 2 == 0 ? j1 : j2;
            if (committed[dispute][d.currentRound][who] && !revealed[dispute][d.currentRound][who] && action % 5 != 0) {
                vm.prank(who); resolution.revealVote(dispute, choices[dispute][d.currentRound][who], EVIDENCE);
                revealed[dispute][d.currentRound][who] = true;
            } else vm.warp(r.revealEnd);
        } else resolution.settleRound(dispute);
    }

    function settle(uint256 disputeSeed, uint256 roundSeed, uint256 actorSeed) public {
        // IDs are sequential and there can be a creation and result dispute for each market.
        uint256 dispute = disputeSeed % 4 + 1;
        (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
        if (d.challenger == address(0)) return;
        uint256 round = roundSeed % (d.currentRound + 1);
        address who = actorSeed % 2 == 0 ? j1 : j2;
        if (!committed[dispute][round][who]) return;
        try resolution.settleVote(dispute, round, who) { ++voteSettlements; } catch (bytes memory reason) {
            bytes4 error = bytes4(reason);
            require(error == BlinkResolution.InvalidState.selector || error == BlinkResolution.AlreadySettled.selector
                || error == BlinkResolution.LosersPending.selector, "unexpected vote settlement failure");
        }
    }

    // A proposal nobody challenged stands from the hard deadline on: the call that finalizes it late is paid the
    // escrow once and ends the market on the proposal, where it used to end INVALID.
    function finalizeLate(uint256 seed) external {
        if (count == 0) return;
        uint256 id = seed % count + 1;
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.PROPOSED) return;
        if (clock.now_() < m.hardDeadline) vm.warp(m.hardDeadline);
        uint256 keeperBefore = shares.balanceOf(address(this));
        resolution.finalizeUnchallenged(id); _paidOnce(id, keeperBefore); _recordFinal(id);
        lateUnchallenged[id] = true; ++lateFinalizations;
        require(markets.getMarket(id).finalOutcome == proposed[id], "a late unchallenged proposal was undone");
    }

    function tick(uint32 delta) external { vm.warp(clock.now_() + uint256(delta) % 6 hours); }

    function _recordFinal(uint256 id) private {
        resolutionBonds[id] = 0; creationBonds[id] = 0; finalizedAt[id] = clock.now_();
    }

    function _timeout(uint256 id) private {
        uint256 keeperBefore = shares.balanceOf(address(this));
        resolution.finalizeTimeout(id);
        if (creationDispute[id] && markets.getMarket(id).state == MarketState.OPEN) {
            // A rejected creation challenge reopened the market: nothing ended, so nobody is paid yet.
            require(shares.balanceOf(address(this)) == keeperBefore, "a reopened market pays no keeper");
            require(clock.now_() < markets.getMarket(id).hardDeadline, "reopened past its deadline");
            resolutionBonds[id] = 0; disputeOf[id] = 0; creationDispute[id] = false;
            return;
        }
        _paidOnce(id, keeperBefore); _recordFinal(id);
    }

    // The call that ended the market received the escrow, exactly once.
    function _paidOnce(uint256 id, uint256 keeperBefore) private {
        require(keeperEscrow[id] == p.keeperReward, "escrow paid twice");
        require(shares.balanceOf(address(this)) - keeperBefore == p.keeperReward, "keeper not paid the escrow");
        keeperEscrow[id] = 0;
    }

    function distribute(uint256 seed) public {
        uint256 id = seed % count + 1;
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.FINAL || m.feesDistributed) return;
        markets.distributeFees(id); fees[id] = 0;
    }

    function redeem(uint256 seed, uint256 actorSeed) public {
        uint256 id = seed % count + 1;
        address who = actorSeed % 3 == 0 ? taker : actorSeed % 3 == 1 ? maker : maker2;
        IBlinkMarkets.Market memory m = markets.getMarket(id);
        if (m.state != MarketState.FINAL || yes[id][who] + no[id][who] == 0) return;
        uint256 payout = m.finalOutcome == Outcome.YES ? yes[id][who] * ONE
            : m.finalOutcome == Outcome.NO ? no[id][who] * ONE : cost[id][who];
        uint256 before = shares.balanceOf(who);
        vm.prank(who); markets.redeem(id);
        require(shares.balanceOf(who) == before + payout, "redemption differs from ghost positions");
        escrow[id] -= payout; yes[id][who] = 0; no[id][who] = 0; cost[id][who] = 0; redemptionStarted[id] = true;
        ++redemptions;
    }

    function claim(uint256 seed) external {
        vm.prank(seed % 2 == 0 ? j1 : j2); jurors.claimRewards();
    }

    // A reward that was sent is always accepted: a refusal would leave a market that cannot finalize.
    function notify(uint256 seed, uint96 amount) external {
        uint256 reward = uint256(amount) % (5 * ONE) + 1;
        address funder = actor("reward funder");
        fundCollateral(funder);
        vm.prank(funder); shares.transfer(address(jurors), reward);
        vm.prank(seed % 2 == 0 ? address(markets) : address(resolution)); jurors.notifyReward(reward);
        ++notifications;
    }

    // Whatever the contract holds beyond its four sums is all that may be notified: one base unit more is refused.
    function notifyUnfunded(uint96 extra) external {
        uint256 covered = jurors.totalStaked() + jurors.totalPending() + jurors.undistributedSlashed() + jurors.rewardsOwed();
        uint256 amount = shares.balanceOf(address(jurors)) - covered + 1 + uint256(extra) % (5 * ONE);
        vm.prank(address(markets));
        try jurors.notifyReward(amount) {
            require(false, "unfunded reward accepted");
        } catch (bytes memory reason) {
            require(bytes4(reason) == BlinkJurors.RewardNotFunded.selector, "unexpected notify failure");
        }
    }

    // Slashes as resolution makes them, without a dispute in front of each: kept by the contract or sent away.
    function slash(uint256 seed, uint96 amount) external {
        address who = seed % 2 == 0 ? j1 : j2;
        address to = seed % 4 < 2 ? address(jurors) : treasury;
        vm.prank(address(resolution)); jurors.slash(who, uint256(amount) % (5 * ONE) + 1, to);
    }

    function assertSolvency() public view {
        uint256 marketLiability = free[maker] + free[maker2];
        uint256 resolutionLiability;
        for (uint256 id = 1; id <= count; ++id) {
            IBlinkMarkets.Market memory m = markets.getMarket(id);
            require(m.escrowMicros == escrow[id] && markets.feePool(id) == fees[id]
                && m.creationBond == creationBonds[id], "ghost market ledger mismatch");
            marketLiability += escrow[id] + fees[id] + creationBonds[id] + keeperEscrow[id];
            resolutionLiability += resolutionBonds[id];
            address[3] memory accounts = [taker, maker, maker2];
            for (uint256 a; a < accounts.length; ++a) {
                (uint256 y, uint256 n) = markets.getPosition(id, accounts[a]);
                require(y == yes[id][accounts[a]] && n == no[id][accounts[a]], "ghost position mismatch");
                require(markets.positionCost(id, accounts[a]) == cost[id][accounts[a]], "ghost cost mismatch");
            }
            // Until someone redeems, the open positions' costs add up to the market's escrow.
            require(redemptionStarted[id] || cost[id][taker] + cost[id][maker] + cost[id][maker2] == m.escrowMicros,
                "costs differ from escrow");
        }
        require(markets.makerFree(maker) == free[maker] && markets.makerFree(maker2) == free[maker2], "ghost free mismatch");
        require(shares.balanceOf(address(markets)) >= marketLiability, "markets insolvent");
        require(shares.balanceOf(address(resolution)) >= resolutionLiability, "resolution insolvent");
        require(jurorsCovered(jurors), "jurors insolvent");
    }

    // The per-level eligible stake counts every juror whose credit now meets the level's threshold (a bit is set whenever a
    // gain, a loss or an import pushes it), and can count more only where credit decayed since the last sync; it is never
    // above all stake. Whatever sequence of stakes, exits, slashes, credit changes and time produced it.
    function assertEligibleStake() external view {
        for (uint8 level = 1; level < 4; ++level) {
            uint256 sum;
            if (jurors.eligibleAt(j1, level, clock.now_())) sum += jurors.stakeAt(j1, clock.now_());
            if (jurors.eligibleAt(j2, level, clock.now_())) sum += jurors.stakeAt(j2, clock.now_());
            require(jurors.eligibleStakeAt(level, clock.now_()) >= sum, "eligible stake below the exactly eligible stake");
            require(jurors.eligibleStakeAt(level, clock.now_()) <= jurors.totalStaked(), "eligible stake above all stake");
        }
    }

    // Admission is exact: a juror is eligible at a timepoint exactly when the registry's credit, decayed to it, meets the
    // level's threshold. At the present that is `creditOf`; the credit record's history makes it so at every timepoint.
    function assertEligibilityIsTheLiveCredit() external view {
        for (uint8 level = 1; level < 4; ++level) {
            require(
                jurors.eligibleAt(j1, level, clock.now_()) == (registry.creditOf(j1, Role.JUROR) >= p.roundCreditThreshold[level]),
                "j1 eligibility differs from its credit"
            );
            require(
                jurors.eligibleAt(j2, level, clock.now_()) == (registry.creditOf(j2, Role.JUROR) >= p.roundCreditThreshold[level]),
                "j2 eligibility differs from its credit"
            );
        }
    }

    function assertDeadline() external view {
        for (uint256 id = 1; id <= count; ++id) {
            IBlinkMarkets.Market memory m = markets.getMarket(id);
            // A proposal or a jury can say INVALID before the deadline; only the undecided end has to wait for it.
            if (m.state == MarketState.FINAL && resolution.undecided(id)) {
                require(finalizedAt[id] >= m.hardDeadline, "undecided INVALID finalized early");
            }
        }
    }

    function assertLateUnchallengedStands() external view {
        for (uint256 id = 1; id <= count; ++id) {
            if (!lateUnchallenged[id]) continue;
            IBlinkMarkets.Market memory m = markets.getMarket(id);
            require(m.state == MarketState.FINAL && m.finalOutcome == proposed[id], "late unchallenged proposal undone");
        }
    }

    function finish() external {
        for (uint256 id = 1; id <= count; ++id) {
            // A timeout can reopen a market once (a rejected creation challenge), so a second one always ends it.
            for (uint256 tries; tries < 2; ++tries) {
                IBlinkMarkets.Market memory m = markets.getMarket(id);
                if (m.state == MarketState.FINAL || m.state == MarketState.CANCELLED) break;
                if (clock.now_() < m.hardDeadline) vm.warp(m.hardDeadline);
                _timeout(id);
            }
            if (markets.getMarket(id).state == MarketState.FINAL) {
                distribute(id - 1);
                for (uint256 a; a < 3; ++a) redeem(id - 1, a);
                require(escrow[id] == 0, "residual escrow");
            }
            require(keeperEscrow[id] == 0, "keeper escrow unpaid");
        }
        // Settle losers across every attempt before retrying coherent claims.
        for (uint256 pass; pass < 2; ++pass) {
            for (uint256 dispute = 1; dispute <= 4; ++dispute) {
                (IBlinkResolution.Dispute memory d,) = resolution.getDispute(dispute);
                if (d.challenger == address(0)) continue;
                for (uint256 round; round <= d.currentRound; ++round) {
                    settle(dispute - 1, round, 0); settle(dispute - 1, round, 1);
                }
            }
        }
        require(jurors.openVotes(j1) + jurors.openVotes(j2) == 0, "residual vote locks");
        assertSolvency();
    }
}

contract ProtocolInvariantTest {
    ProtocolHandler private handler;

    function setUp() public { handler = new ProtocolHandler(); handler.setUp(); }

    struct FuzzSelector { address addr; bytes4[] selectors; }

    function targetSelectors() public view returns (FuzzSelector[] memory selected) {
        bytes4[] memory selectors = new bytes4[](18);
        selectors[0] = handler.create.selector; selectors[1] = handler.register.selector;
        selectors[2] = handler.stake.selector; selectors[3] = handler.unstake.selector;
        selectors[4] = handler.withdraw.selector; selectors[5] = handler.fill.selector;
        selectors[6] = handler.progress.selector; selectors[7] = handler.settle.selector;
        selectors[8] = handler.tick.selector; selectors[9] = handler.distribute.selector;
        selectors[10] = handler.redeem.selector; selectors[11] = handler.claim.selector;
        selectors[12] = handler.progress.selector; selectors[13] = handler.progress.selector;
        selectors[14] = handler.finalizeLate.selector;
        selectors[15] = handler.notify.selector; selectors[16] = handler.notifyUnfunded.selector;
        selectors[17] = handler.slash.selector;
        selected = new FuzzSelector[](1); selected[0] = FuzzSelector(address(handler), selectors);
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1); targets[0] = address(handler);
    }

    function invariant_protocolSolvency() public view { handler.assertSolvency(); }
    function invariant_securityBound() public view { require(!handler.securityViolation(), "unsafe successful operation"); }
    function invariant_noInvalidBeforeHardDeadline() public view { handler.assertDeadline(); }
    function invariant_aLateUnchallengedProposalStands() public view { handler.assertLateUnchallengedStands(); }
    function invariant_eligibleStakeCoversTheEligibleJurors() public view { handler.assertEligibleStake(); }
    function invariant_eligibilityIsTheLiveCredit() public view { handler.assertEligibilityIsTheLiveCredit(); }
    function afterInvariant() public { handler.finish(); }

    function test_handlerFinalizesAnUnchallengedProposalAfterTheHardDeadline() public {
        handler.create(49);
        handler.progress(0, 1); // propose market 1
        handler.finalizeLate(0);
        require(handler.lateFinalizations() == 1 && handler.lateUnchallenged(1), "late finalization coverage");
        handler.finish();
        invariant_protocolSolvency(); invariant_aLateUnchallengedProposalStands();
    }

    function test_handlerFundsNotifiesAndSlashes() public {
        handler.notify(0, 1e18);
        handler.slash(0, 1e18);
        handler.notifyUnfunded(0);
        handler.unstake(0, type(uint96).max);
        handler.notify(1, 1e18);
        require(handler.notifications() == 2, "notify coverage");
        handler.finish();
        invariant_protocolSolvency();
    }

    function test_handlerReachesAppealAndRedemption() public {
        handler.create(49);
        handler.progress(0, 1); // propose market 1
        handler.progress(0, 1); // challenge
        handler.progress(0, 0); handler.progress(0, 1); // commit both
        handler.progress(0, 0); // advance to reveal
        handler.progress(0, 1); handler.progress(0, 0); // reveal (action 0 deliberately skips)
        handler.progress(0, 1); // settle
        handler.progress(0, 0); // appeal
        for (uint256 i; i < 20; ++i) handler.progress(0, uint8(i % 4));
        handler.finish();
        invariant_protocolSolvency(); invariant_securityBound(); invariant_noInvalidBeforeHardDeadline();
        require(handler.successfulCreates() == 2, "two market creation coverage");
        require(handler.appeals() > 0 && handler.redemptions() > 0 && handler.voteSettlements() > 0, "deep path coverage");
    }
}
