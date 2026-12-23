// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolScenario} from "./Lifecycle.t.sol";
import {ONE, MICRO} from "./ProtocolBase.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Role, Outcome} from "../../src/protocol/BlinkTypes.sol";

/// Selling to a maker and the automatic merge (spec O-50 to O-54), on the examples of the spec and at each refusal.
abstract contract EarlyExitBase is ProtocolScenario {
    uint8 internal constant YES = 0;
    uint8 internal constant NO = 1;
    uint256 internal id;
    address internal other;

    event PositionSold(
        uint256 indexed marketId, bytes32 indexed digest, address maker, address indexed seller, uint8 side,
        uint64 quantity, uint16 priceBps, uint256 proceeds, uint256 costMoved, uint256 refundOnly, uint256 fee
    );
    event PositionMerged(
        uint256 indexed marketId, address indexed account, uint256 pairs, uint256 released, uint256 deferred, uint256 refundOnly
    );

    function setUp() public override {
        super.setUp();
        other = _role(actor("another trader"), Role.TRADER);
        // More juror stake, so that the security bound allows a market of 600 pairs next to the first.
        address[2] memory stakers = [j1, j2];
        for (uint256 i; i < 2; ++i) {
            fundStake(stakers[i]);
            vm.prank(stakers[i]); jurors.stake(1_500 * ONE);
        }
        id = _create(300);
        _open(id);
    }

    function _buy(uint256 key, address who, uint8 side, uint64 quantity, uint16 price) internal {
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _quoteAt(id, key, who, side, quantity, price);
        vm.prank(who); markets.fillQuote(q, sig);
    }

    function _buyFails(bytes4 error, uint256 key, address who, uint8 side, uint64 quantity) internal {
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _quoteAt(id, key, who, side, quantity, 5000);
        _refused(error, q, sig);
    }

    function _saleQuote(uint256 key, address who, uint8 side, uint64 quantity, uint16 price, uint256 minCost)
        internal returns (IBlinkMarkets.Quote memory q, bytes memory sig)
    {
        (q,) = _quoteAt(id, key, who, side, quantity, price);
        q.action = 1;
        q.minCost = minCost;
        sig = _signed(key, q);
    }

    function _sell(uint256 key, address who, uint8 side, uint64 quantity, uint16 price) internal {
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _saleQuote(key, who, side, quantity, price, 0);
        vm.prank(who); markets.fillQuote(q, sig);
    }

    function _sellFails(bytes4 error, uint256 key, address who, uint8 side, uint64 quantity, uint16 price, uint256 minCost) internal {
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _saleQuote(key, who, side, quantity, price, minCost);
        _refused(error, q, sig);
    }

    function _refused(bytes4 error, IBlinkMarkets.Quote memory q, bytes memory sig) internal {
        vm.expectRevert(error);
        vm.prank(q.taker); markets.fillQuote(q, sig);
    }

    function _is(address who, uint256 yes, uint256 no, uint256 cost, uint256 refundOnly, uint256 deferred) internal view {
        (uint256 y, uint256 n) = markets.getPosition(id, who);
        (uint256 r, uint256 d) = markets.positionClaims(id, who);
        eq(y, yes); eq(n, no); eq(r, refundOnly); eq(d, deferred);
        eq(markets.positionCost(id, who), cost + refundOnly);
        require(markets.hasInterest(id, who) == (yes + no + cost + refundOnly + deferred != 0), "interest");
    }

    function _finalize(Outcome outcome) internal {
        vm.prank(address(resolution)); markets.finalize(id, outcome, address(this));
    }
}

contract EarlyExitTest is EarlyExitBase {
    function _redeems(address who, uint256 payout) private {
        uint256 before = shares.balanceOf(who);
        vm.prank(who); markets.redeem(id);
        eq(shares.balanceOf(who) - before, payout);
    }

    // The payouts of taker, maker and maker2, on the outcome.
    function _pays(Outcome outcome, uint256 taker_, uint256 maker_, uint256 maker2_) private {
        _finalize(outcome);
        if (markets.hasInterest(id, taker)) _redeems(taker, taker_); else eq(taker_, 0);
        if (markets.hasInterest(id, maker)) _redeems(maker, maker_); else eq(maker_, 0);
        if (markets.hasInterest(id, maker2)) _redeems(maker2, maker2_); else eq(maker2_, 0);
        eq(markets.getMarket(id).escrowMicros, 0);
    }

    // O-51, a gain: 10 YES bought at 0.30 from maker and sold at 0.70 to maker2.
    function _gain() private {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        uint256 before = shares.balanceOf(taker);
        uint256 free = markets.makerFree(maker2);
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _saleQuote(MAKER2_KEY, taker, YES, 10, 7000, 3 * ONE);
        vm.expectEmit(true, true, true, true);
        emit PositionSold(id, markets.hashQuote(q), maker2, taker, YES, 10, 7000, 7 * ONE, 3 * ONE, 0, p.minTakerFee);
        vm.prank(taker); markets.fillQuote(q, sig);
        eq(shares.balanceOf(taker) - before, 7 * ONE - p.minTakerFee);
        eq(free - markets.makerFree(maker2), 7 * ONE);
        _is(taker, 0, 0, 0, 0, 0);
        _is(maker2, 10, 0, 3 * ONE, 0, 0);
        eq(markets.getMarket(id).totalMintedPairs, 10);
    }

    function test_aGainOnYes() public { _gain(); _pays(Outcome.YES, 0, 0, 10 * ONE); }
    function test_aGainOnNo() public { _gain(); _pays(Outcome.NO, 0, 10 * ONE, 0); }
    function test_aGainOnInvalid() public { _gain(); _pays(Outcome.INVALID, 0, 7 * ONE, 3 * ONE); }

    // O-51, a loss: 10 YES bought at 0.70 and sold at 0.05.
    function _loss() private {
        _buy(MAKER_KEY, taker, YES, 10, 7000);
        _sell(MAKER2_KEY, taker, YES, 10, 500);
        _is(taker, 0, 0, 0, 65 * ONE / 10, 0);
        _is(maker2, 10, 0, ONE / 2, 0, 0);
    }

    function test_aLossOnYes() public { _loss(); _pays(Outcome.YES, 0, 0, 10 * ONE); }
    function test_aLossOnNo() public { _loss(); _pays(Outcome.NO, 0, 10 * ONE, 0); }
    function test_aLossOnInvalid() public { _loss(); _pays(Outcome.INVALID, 65 * ONE / 10, 3 * ONE, ONE / 2); }

    // O-52: a maker sells YES at 0.60 and NO at 0.60; its pair cost 0.80.
    function _spread() private {
        _buy(MAKER_KEY, taker, YES, 1, 6000);
        uint256 free = markets.makerFree(maker);
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _quoteAt(id, MAKER_KEY, other, NO, 1, 6000);
        vm.expectEmit(true, true, true, true);
        emit PositionMerged(id, maker, 1, 8 * ONE / 10, 2 * ONE / 10, 0);
        vm.prank(other); markets.fillQuote(q, sig);
        uint256 makerFee = ONE * p.feeBps * p.makerFeeShareBps / 100_000_000;
        eq(free - 4 * ONE / 10 - makerFee + 8 * ONE / 10, markets.makerFree(maker));
        _is(maker, 0, 0, 0, 0, 2 * ONE / 10);
        eq(markets.getMarket(id).escrowMicros, 12 * ONE / 10);
        eq(markets.getMarket(id).totalMintedPairs, 1);
    }

    function test_aSpreadOnYes() public { _spread(); _pays(Outcome.YES, ONE, 2 * ONE / 10, 0); }
    function test_aSpreadOnNo() public { _spread(); _finalize(Outcome.NO); _redeems(other, ONE); _redeems(maker, 2 * ONE / 10); }
    function test_aSpreadOnInvalid() public {
        _spread(); _finalize(Outcome.INVALID); _redeems(taker, 6 * ONE / 10); _redeems(other, 6 * ONE / 10); _redeems(maker, 0);
        eq(markets.getMarket(id).escrowMicros, 0);
    }

    // O-52: the maker buys back at 0.70 what it sold at 0.30. Its pair cost 1, and nothing waits.
    function test_buyBackDearerReleasesTheWholePair() public {
        _buy(MAKER_KEY, taker, YES, 1, 3000);
        uint256 free = markets.makerFree(maker);
        _sell(MAKER_KEY, taker, YES, 1, 7000);
        eq(markets.makerFree(maker), free - 7 * ONE / 10 + ONE);
        _is(maker, 0, 0, 0, 0, 0);
        _is(taker, 0, 0, 0, 0, 0);
        eq(markets.getMarket(id).escrowMicros, 0);
        eq(markets.getMarket(id).totalMintedPairs, 0);
        _finalize(Outcome.YES);
        vm.expectRevert(BlinkMarkets.NoPosition.selector);
        vm.prank(taker); markets.redeem(id);
    }

    // O-52: the maker buys back at 0.30 what it sold at 0.70. It gets 0.60 now and its gain of 0.40 at FINAL.
    function _buyBackCheaper() private {
        _buy(MAKER_KEY, taker, YES, 1, 7000);
        uint256 free = markets.makerFree(maker);
        _sell(MAKER_KEY, taker, YES, 1, 3000);
        eq(markets.makerFree(maker), free - 3 * ONE / 10 + 6 * ONE / 10);
        _is(maker, 0, 0, 0, 0, 4 * ONE / 10);
        _is(taker, 0, 0, 0, 4 * ONE / 10, 0);
    }

    function test_buyBackCheaperOnYes() public { _buyBackCheaper(); _pays(Outcome.YES, 0, 4 * ONE / 10, 0); }
    function test_buyBackCheaperOnNo() public { _buyBackCheaper(); _pays(Outcome.NO, 0, 4 * ONE / 10, 0); }
    function test_buyBackCheaperOnInvalid() public { _buyBackCheaper(); _pays(Outcome.INVALID, 4 * ONE / 10, 0, 0); }

    // A pair that cost more than one unit: YES at 0.70, then NO at 0.60.
    function _dearPair() private {
        _buy(MAKER_KEY, taker, YES, 1, 7000);
        uint256 before = shares.balanceOf(taker);
        _buy(MAKER2_KEY, taker, NO, 1, 6000);
        eq(shares.balanceOf(taker), before - 6 * ONE / 10 - 6 * ONE / 1000 + ONE);
        _is(taker, 0, 0, 0, 3 * ONE / 10, 0);
    }

    function test_aDearPairOnYes() public { _dearPair(); _pays(Outcome.YES, 0, 0, ONE); }
    function test_aDearPairOnNo() public { _dearPair(); _pays(Outcome.NO, 0, ONE, 0); }
    function test_aDearPairOnInvalid() public { _dearPair(); _pays(Outcome.INVALID, 3 * ONE / 10, 3 * ONE / 10, 4 * ONE / 10); }

    function test_aSaleRecordsItsFeeUnderTheSeller() public {
        _buy(MAKER_KEY, taker, YES, 10, 5000);
        uint256 pool = markets.feePool(id);
        uint256 total = markets.feesPaidTotal(id);
        uint256 seller = markets.feesPaidBy(id, taker);
        _sell(MAKER2_KEY, taker, YES, 1, 5000);
        eq(markets.feePool(id) - pool, p.minTakerFee);
        eq(markets.feesPaidTotal(id) - total, p.minTakerFee);
        eq(markets.feesPaidBy(id, taker) - seller, p.minTakerFee);
        eq(markets.feesPaidBy(id, maker2), 0);
        // A price below the floor goes to the fee, whole.
        uint256 before = shares.balanceOf(taker);
        _sell(MAKER2_KEY, taker, YES, 1, 1);
        eq(shares.balanceOf(taker), before);
        eq(markets.feesPaidBy(id, taker) - seller, p.minTakerFee + ONE / 10_000);
    }

    function test_aMakerPaysBeforeItsMergeReleasesAnything() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000); // the maker holds 10 NO at 0.70
        uint256 free = markets.makerFree(maker);
        // Buying 10 YES at 0.70 releases 10 at once, but the 7 must be there first.
        vm.prank(maker); markets.withdrawMaker(free - 7 * ONE + 1);
        _sellFails(BlinkMarkets.InsufficientMakerBalance.selector, MAKER_KEY, taker, YES, 10, 7000, 0);
        vm.prank(maker); markets.depositMaker(1);
        _sell(MAKER_KEY, taker, YES, 10, 7000);
        eq(markets.makerFree(maker), 10 * ONE);
    }

    function test_aMakerNeedsItsSideAndItsFee() public {
        uint256 free = markets.makerFree(maker);
        uint256 makerFee = 10 * ONE * p.feeBps * p.makerFeeShareBps / 100_000_000;
        vm.prank(maker); markets.withdrawMaker(free - 5 * ONE - makerFee + 1);
        _buyFails(BlinkMarkets.InsufficientMakerBalance.selector, MAKER_KEY, taker, YES, 10);
        vm.prank(maker); markets.depositMaker(1);
        _buy(MAKER_KEY, taker, YES, 10, 5000);
        eq(markets.makerFree(maker), 0);
    }

    function _bigMarket() private {
        vm.prank(maker); markets.depositMaker(300 * ONE);
        id = _create(600);
        _open(id);
    }

    function test_theTraderCapIsOnTheSharesHeld() public {
        _bigMarket();
        for (uint256 i; i < 5; ++i) _buy(i % 2 == 0 ? MAKER_KEY : MAKER2_KEY, taker, YES, 100, 5000);
        _buyFails(BlinkMarkets.CapExceeded.selector, MAKER_KEY, taker, YES, 1);
        _sell(MAKER_KEY, taker, YES, 40, 5000);
        _buy(MAKER2_KEY, taker, YES, 40, 5000);
        _buyFails(BlinkMarkets.CapExceeded.selector, MAKER2_KEY, taker, YES, 1);
        // Buying the other side at the cap merges, so it holds less afterwards.
        _buy(MAKER2_KEY, taker, NO, 1, 5000);
        (uint256 yes, uint256 no) = markets.getPosition(id, taker);
        eq(yes, 499); eq(no, 0);
    }

    function test_anAccountAboveTheCapSellsButDoesNotFillWhileItStaysAbove() public {
        _bigMarket();
        // A maker has no cap: it buys more than 500 NO from others' opening fills.
        for (uint256 i; i < 4; ++i) _buy(MAKER_KEY, taker, YES, 100, 5000);
        for (uint256 i; i < 2; ++i) _buy(MAKER_KEY, other, YES, 100, 5000);
        vm.prank(maker); registry.joinRole(Role.TRADER, p.minRoleStake);
        _buyFails(BlinkMarkets.CapExceeded.selector, MAKER2_KEY, maker, YES, 99); // 501 left
        _sell(MAKER2_KEY, maker, NO, 1, 5000);
        _buy(MAKER2_KEY, maker, YES, 99, 5000);
        (, uint256 no) = markets.getPosition(id, maker);
        eq(no, 500);
    }

    function test_theFillCapIsForOpeningOnly() public {
        _buyFails(BlinkMarkets.InvalidQuantity.selector, MAKER_KEY, taker, YES, p.maxFillShares + 1);
        _buy(MAKER_KEY, taker, YES, p.maxFillShares, 5000);
        _buy(MAKER_KEY, taker, YES, 1, 5000);
        _sell(MAKER2_KEY, taker, YES, p.maxFillShares + 1, 5000);
        _is(taker, 0, 0, 0, 0, 0);
    }

    function _fullMarket() private {
        id = _create(10);
        _open(id);
        _buy(MAKER_KEY, taker, YES, 10, 5000);
        _buyFails(BlinkMarkets.CapExceeded.selector, MAKER2_KEY, other, YES, 1);
    }

    function test_aFullMarketHasRoomAfterAMerge() public {
        _fullMarket();
        _sell(MAKER2_KEY, taker, YES, 5, 5000); // maker2 only takes over: still full
        _buyFails(BlinkMarkets.CapExceeded.selector, MAKER_KEY, other, YES, 1);
        _sell(MAKER_KEY, taker, YES, 5, 5000); // the first maker merges five pairs
        eq(markets.getMarket(id).totalMintedPairs, 5);
        _buy(MAKER_KEY, other, YES, 5, 5000);
        _buyFails(BlinkMarkets.CapExceeded.selector, MAKER_KEY, other, YES, 1);
    }

    function test_closingWithTheOtherSideInAFullMarket() public {
        _fullMarket();
        // NO at 0.40 makes a pair of cost 0.90: 0.10 stays in the escrow, which has no room.
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _quoteAt(id, MAKER2_KEY, taker, NO, 1, 4000);
        _refused(BlinkMarkets.CapExceeded.selector, q, sig);
        // The pair cost one unit, so the escrow does not grow.
        _buy(MAKER2_KEY, taker, NO, 1, 5000);
        eq(markets.getMarket(id).escrowMicros, 10 * ONE);
        // The maker holds the NO side and merges the whole quantity as well: 1 comes in, 0.90 and 1 go out.
        _buy(MAKER_KEY, taker, NO, 1, 4000);
        // A sale still works, whatever the price.
        _sell(MAKER2_KEY, taker, YES, 1, 4000);
        eq(markets.getMarket(id).escrowMicros, 91 * ONE / 10);
    }

    function test_mergedFillsLeaveNothingInTheContractBeyondItsLedger() public {
        _gain(); _buy(MAKER2_KEY, taker, NO, 7, 3333); _sell(MAKER_KEY, taker, NO, 3, 1234); _buy(MAKER_KEY, taker, YES, 9, 7777);
        eq(shares.balanceOf(address(markets)), markets.getMarket(id).escrowMicros + markets.feePool(id)
            + markets.getMarket(id).creationBond + markets.makerFree(maker) + markets.makerFree(maker2));
    }

    // j1 trades before the vote: a claim without shares is an interest like shares.
    function _jurorWith(bool refundOnly) private returns (uint256 dispute) {
        vm.prank(j1); registry.joinRole(refundOnly ? Role.TRADER : Role.MAKER, p.minRoleStake);
        if (refundOnly) {
            _buy(MAKER_KEY, j1, YES, 1, 7000);
            _sell(MAKER_KEY, j1, YES, 1, 3000);
            _is(j1, 0, 0, 0, 4 * ONE / 10, 0);
        } else {
            vm.prank(maker); registry.joinRole(Role.TRADER, p.minRoleStake);
            _buy(MAKER_KEY, taker, YES, 1, 7000);
            _sell(MAKER_KEY, taker, YES, 1, 3000);
            _is(maker, 0, 0, 0, 0, 4 * ONE / 10);
        }
        _propose(id);
        vm.prank(challenger); dispute = resolution.challengeResult(id, Outcome.NO, EVIDENCE);
    }

    function test_aRefundOnlyClaimBarsTheVoteAndIsRedeemed() public {
        uint256 dispute = _jurorWith(true);
        vm.expectRevert(BlinkResolution.ConflictedJuror.selector);
        vm.prank(j1); resolution.commitVote(dispute, EVIDENCE);
        _commit(dispute, j2, 0);
        _finalize(Outcome.INVALID);
        _redeems(j1, 4 * ONE / 10);
        vm.expectRevert(BlinkMarkets.NoPosition.selector);
        vm.prank(j1); markets.redeem(id);
    }

    function test_aDeferredClaimBarsTheVoteAndIsRedeemed() public {
        fundStake(maker);
        vm.startPrank(maker); stakeToken.approve(address(jurors), type(uint256).max); jurors.stake(100 * ONE); vm.stopPrank();
        uint256 dispute = _jurorWith(false);
        vm.expectRevert(BlinkResolution.ConflictedJuror.selector);
        vm.prank(maker); resolution.commitVote(dispute, EVIDENCE);
        _commit(dispute, j2, 0);
        _finalize(Outcome.NO);
        _redeems(maker, 4 * ONE / 10);
    }
}

/// The refusals of a sale, in a contract of their own: together the two are too large to compile.
contract EarlyExitRefusalTest is EarlyExitBase {
    function test_aSaleBelowMinCostOrAboveTheSharesHeldIsRefused() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        _sellFails(BlinkMarkets.CostTooLow.selector, MAKER2_KEY, taker, YES, 10, 7000, 3 * ONE + 1);
        _sellFails(BlinkMarkets.NoPosition.selector, MAKER2_KEY, taker, YES, 11, 7000, 0);
        _sellFails(BlinkMarkets.NoPosition.selector, MAKER2_KEY, taker, NO, 1, 7000, 0);
        _sellFails(BlinkMarkets.InvalidQuantity.selector, MAKER2_KEY, taker, YES, 0, 7000, 0);
        _sellFails(BlinkMarkets.InvalidTaker.selector, MAKER_KEY, maker, NO, 1, 7000, 0);
        _is(taker, 10, 0, 3 * ONE, 0, 0);
    }

    function test_aSaleFollowsTheTimesOfBuying() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        uint64 closeAt = markets.getMarket(id).closeAt;
        vm.warp(closeAt - 30);
        _sell(MAKER2_KEY, taker, YES, 1, 5000);
        vm.warp(closeAt);
        _sellFails(BlinkMarkets.MarketClosed.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
        vm.prank(address(resolution)); markets.setProposed(id);
        _sellFails(BlinkMarkets.MarketNotOpen.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
        vm.prank(address(resolution)); markets.setDisputed(id);
        _sellFails(BlinkMarkets.MarketNotOpen.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
        _finalize(Outcome.YES);
        _sellFails(BlinkMarkets.MarketNotOpen.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
        id = _create(10);
        _sellFails(BlinkMarkets.MarketNotOpen.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
        vm.startPrank(address(resolution));
        markets.markCreationChallenged(id);
        markets.resolveCreation(id, true, challenger, address(this));
        vm.stopPrank();
        _sellFails(BlinkMarkets.MarketNotOpen.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
    }

    function test_aSaleNeedsAFreshQuote() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, 0);
        vm.prank(taker); markets.fillQuote(q, sig);
        _refused(BlinkMarkets.QuoteAlreadyConsumed.selector, q, sig);
        (q, sig) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, 0);
        vm.prank(maker2); markets.cancelQuote(q);
        _refused(BlinkMarkets.QuoteAlreadyCancelled.selector, q, sig);
        (q, sig) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, 0);
        vm.prank(maker2); markets.incrementMakerEpoch();
        _refused(BlinkMarkets.EpochMismatch.selector, q, sig);
    }

    function test_aSaleKeepsTheRulesOfTheQuoteItself() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        _sellFails(BlinkMarkets.InvalidSide.selector, MAKER2_KEY, taker, 2, 1, 5000, 0);
        _sellFails(BlinkMarkets.InvalidPrice.selector, MAKER2_KEY, taker, YES, 1, 0, 0);
        _sellFails(BlinkMarkets.InvalidPrice.selector, MAKER2_KEY, taker, YES, 1, 10_000, 0);
        (IBlinkMarkets.Quote memory q,) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, 0);
        q.specHash = keccak256("another spec");
        _refused(BlinkMarkets.InvalidSpec.selector, q, _signed(MAKER2_KEY, q));
        (q,) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, 0);
        q.expiresAt = q.validAfter + 61;
        _refused(BlinkMarkets.InvalidQuoteTime.selector, q, _signed(MAKER2_KEY, q));
        q.expiresAt = uint64(block.timestamp);
        q.validAfter = q.expiresAt - 1;
        _refused(BlinkMarkets.InvalidQuoteTime.selector, q, _signed(MAKER2_KEY, q));
    }

    function test_theBuyerNeedsTheMakerRoleAndTheSellerNone() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        vm.prank(taker); registry.requestRoleExit(Role.TRADER);
        _sell(MAKER2_KEY, taker, YES, 4, 5000);
        _is(taker, 6, 0, 18 * ONE / 10, 0, 0);
        // A maker holds shares too, and sells them like anyone.
        _sell(MAKER2_KEY, maker, NO, 4, 5000);
        vm.prank(maker2); registry.requestRoleExit(Role.MAKER);
        _sellFails(BlinkMarkets.MissingRole.selector, MAKER2_KEY, taker, YES, 1, 5000, 0);
    }

    function test_aSignatureHoldsForOneActionAndOneCost() public {
        _buy(MAKER_KEY, taker, YES, 10, 3000);
        (IBlinkMarkets.Quote memory q, bytes memory sig) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, 0);
        q.action = 0;
        _refused(BlinkMarkets.InvalidSignature.selector, q, sig);
        (q, sig) = _quoteAt(id, MAKER2_KEY, taker, YES, 1, 5000);
        q.action = 1;
        _refused(BlinkMarkets.InvalidSignature.selector, q, sig);
        (q, sig) = _saleQuote(MAKER2_KEY, taker, YES, 1, 5000, ONE / 10);
        q.minCost = 0;
        _refused(BlinkMarkets.InvalidSignature.selector, q, sig);
        // An action that does not exist, and an opening quote with a cost, are refused although they are signed.
        q.action = 2;
        _refused(BlinkMarkets.InvalidAction.selector, q, _signed(MAKER2_KEY, q));
        q.action = 0; q.minCost = 1;
        _refused(BlinkMarkets.InvalidAction.selector, q, _signed(MAKER2_KEY, q));
    }

    function test_theOldDomainAndTheOldQuoteAreRefused() public {
        (IBlinkMarkets.Quote memory q,) = _quoteAt(id, MAKER_KEY, taker, YES, 1, 5000);
        bytes32 domainType = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
        bytes32 oldType = keccak256(
            "Quote(uint256 marketId,bytes32 specHash,address maker,address taker,uint8 side,uint64 quantity,uint16 priceBps,uint64 validAfter,uint64 expiresAt,uint256 nonce,uint256 epoch)"
        );
        bytes32 newBody = keccak256(abi.encode(markets.QUOTE_TYPEHASH(), q));
        bytes32 oldBody = keccak256(bytes.concat(abi.encode(oldType, q.marketId, q.specHash, q.maker, q.taker, q.side),
            abi.encode(q.quantity, q.priceBps, q.validAfter, q.expiresAt, q.nonce, q.epoch)));
        bytes32[2] memory versions = [keccak256("0.2"), keccak256("0.3")];
        bytes32[2] memory bodies = [oldBody, newBody];
        for (uint256 i; i < 4; ++i) {
            bytes32 domain =
                keccak256(abi.encode(domainType, keccak256("Blink RFQ"), versions[i / 2], block.chainid, address(markets)));
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, keccak256(abi.encodePacked("\x19\x01", domain, bodies[i % 2])));
            if (i < 3) { _refused(BlinkMarkets.InvalidSignature.selector, q, abi.encodePacked(r, s, v)); continue; }
            vm.prank(taker); markets.fillQuote(q, abi.encodePacked(r, s, v));
        }
    }
}
