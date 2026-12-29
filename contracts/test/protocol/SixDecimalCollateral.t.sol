// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UnitHarness, DecimalToken} from "./UnitHarness.sol";
import {Outcome} from "../../src/protocol/BlinkTypes.sol";

/// @notice A generation on a 6-decimal collateral, the deployed p2-alpha-1's. At 18 decimals every fee splits exactly,
/// so the rounding of fees and redemptions can only be tested here.
contract SixDecimalCollateralTest is UnitHarness {
    uint256 private constant SIX = 1e6;

    function setUp() public override {
        super.setUp();
        _setUpOn(new DecimalToken(6), 100 * SIX);
    }

    function test_unitIsOneMillion() public view {
        eq(markets.UNIT(), SIX);
    }

    // At a 1 bps fee the taker's 1 base unit of fee is under the floor of 1,000, and the maker's share of the fee on the
    // notional is 25: the pool is 1,025, and no share of it divides exactly.
    function test_feeRoundingConservesPool() public {
        feeBps = 1;
        _setUpOn(new DecimalToken(6), 100 * SIX);
        uint256 id = _create(creator, 100);
        _open(id);
        uint256 before = col.balanceOf(taker);
        _fill(id, taker, 0, 1, 101);
        eq(before - col.balanceOf(taker), 11_100); // the cost of 10,100, and the floor of 1,000 where 1 bps would be 1
        eq(markets.feePool(id), 1_025); // the taker's floor of 1,000 and the maker's 25
        _unchallenged(id, Outcome.YES);
        uint256 creatorBefore = col.balanceOf(creator);
        uint256 proposerBefore = col.balanceOf(proposer);
        uint256 jurorsBefore = col.balanceOf(address(jurors));
        uint256 treasuryBefore = col.balanceOf(treasury);
        vm.prank(keeper);
        markets.distributeFees(id);
        // Creator 256 of 256.25; resolution 153 of 153.75, less a tip of 7 of 7.65; jurors and bounty 153 each, the bounty
        // having no winner; treasury 307 of 307.5, and the three base units that the five shares floor away.
        eq(col.balanceOf(creator) - creatorBefore, 256);
        eq(col.balanceOf(proposer) - proposerBefore, 146);
        eq(col.balanceOf(address(jurors)) - jurorsBefore, 306);
        eq(col.balanceOf(keeper), 7);
        eq(col.balanceOf(treasury) - treasuryBefore, 310);
        eq(markets.feePool(id), 0);
    }

    // The maker's fee is floored, and a fill small enough can pay none: at 1 bps of 50 and a share of 1 bps, 1 share
    // owes half a base unit and 3 owe one and a half. At 18 decimals the same fills divide exactly.
    function test_theMakerFeeRoundsDownToWholeBaseUnits() public {
        feeBps = 50;
        makerShareBps = 1;
        _setUpOn(new DecimalToken(6), 100 * SIX);
        uint256 id = _create(creator, 100);
        _open(id);
        uint256 free = markets.makerFree(maker);
        _fill(id, taker, 0, 1, 5000);
        eq(free - markets.makerFree(maker), SIX / 2); // the maker's cost only
        eq(markets.feesPaidBy(id, maker), 0);
        eq(markets.feePool(id), 2_500); // the taker's 0.5% of 500,000
        free = markets.makerFree(maker);
        _fill(id, taker, 0, 3, 5000);
        eq(free - markets.makerFree(maker), 3 * SIX / 2 + 1);
        eq(markets.feesPaidBy(id, maker), 1);
        eq(markets.feePool(id), 2_500 + 3 * 2_500 + 1);
    }

    function testFuzz_feeSplitConservesPool(uint64 rawQuantity, uint16 rawPrice) public {
        uint256 id = _create(creator, 100);
        _open(id);
        _fill(id, taker, 0, rawQuantity % 100 + 1, rawPrice % 9999 + 1);
        uint256 pool = markets.feePool(id);
        uint256 resolutionShare = pool * p.resolutionShareBps / 10_000;
        uint256 tip = resolutionShare * p.keeperTipBps / 10_000;
        _unchallenged(id, Outcome.YES);
        uint256 creatorBefore = col.balanceOf(creator);
        uint256 proposerBefore = col.balanceOf(proposer);
        uint256 jurorsBefore = col.balanceOf(address(jurors));
        uint256 treasuryBefore = col.balanceOf(treasury);
        vm.prank(keeper);
        markets.distributeFees(id);
        uint256 toCreator = pool * p.creatorShareBps / 10_000;
        uint256 toProposer = resolutionShare - tip;
        uint256 toJurors = pool * p.jurorShareBps / 10_000 + pool * p.bountyShareBps / 10_000;
        eq(col.balanceOf(creator) - creatorBefore, toCreator);
        eq(col.balanceOf(proposer) - proposerBefore, toProposer);
        eq(col.balanceOf(address(jurors)) - jurorsBefore, toJurors);
        eq(col.balanceOf(keeper), tip);
        eq(col.balanceOf(treasury) - treasuryBefore, pool - toCreator - toProposer - toJurors - tip);
    }

    function _redeemOutcome(Outcome outcome) private {
        uint256 id = _create(creator, 100);
        _open(id);
        _fill(id, taker, 0, 11, 6001);
        _fill(id, otherTaker, 1, 7, 3033);
        _fill(id, taker, 1, 3, 4001);
        uint256 held = col.balanceOf(address(markets));
        uint256 bond = markets.getMarket(id).creationBond;
        uint256 fees = markets.feePool(id);
        if (outcome == Outcome.INVALID) _timeout(id);
        else _unchallenged(id, outcome);
        uint256 paid;
        // Both orders of distribution and redemption: the fee dust must not change what a redemption pays.
        if (outcome == Outcome.NO) markets.distributeFees(id);
        paid += _redeem(id, taker, outcome);
        paid += _redeem(id, maker, outcome);
        paid += _redeem(id, otherTaker, outcome);
        if (outcome != Outcome.NO) markets.distributeFees(id);
        eq(markets.getMarket(id).escrowMicros, 0);
        eq(paid, 8_000_600); // 21 paid in, less the 12.9994 that the merges gave back
        eq(held, paid + fees + bond + markets.makerFree(maker));
        eq(col.balanceOf(address(markets)), markets.makerFree(maker));
        uint256 free = markets.makerFree(maker);
        vm.prank(maker);
        markets.withdrawMaker(free);
        eq(col.balanceOf(address(markets)), 0);
    }

    function _redeem(uint256 id, address who, Outcome outcome) private returns (uint256 payout) {
        (uint256 yes, uint256 no) = markets.getPosition(id, who);
        (, uint256 deferred) = markets.positionClaims(id, who);
        payout = outcome == Outcome.INVALID ? _netPaid(who) : (outcome == Outcome.YES ? yes : no) * SIX + deferred;
        if (outcome == Outcome.INVALID) eq(markets.positionCost(id, who), payout);
        uint256 before = col.balanceOf(who);
        vm.prank(who);
        markets.redeem(id);
        eq(col.balanceOf(who) - before, payout);
    }

    // What each account paid for its shares in `_redeemOutcome`'s three fills, at 100 base units per basis point of price:
    // the taker 11 at 6001 and 3 at 4001, the other taker 7 at 3033, and the maker the rest of 21 whole units. Less what
    // their merges gave back: 3 pairs to the taker, and 7 pairs and 3 pairs of cost 2.9994 to the maker.
    function _netPaid(address who) private view returns (uint256) {
        if (who == taker) return 11 * 6001 * 100 + 3 * 4001 * 100 - 3 * SIX;
        if (who == otherTaker) return 7 * 3033 * 100;
        return 21 * SIX - 11 * 6001 * 100 - 3 * 4001 * 100 - 7 * 3033 * 100 - 7 * SIX - 2_999_400;
    }

    function test_redeemPaysYes() public { _redeemOutcome(Outcome.YES); }
    function test_redeemPaysNo() public { _redeemOutcome(Outcome.NO); }
    function test_redeemPaysInvalid() public { _redeemOutcome(Outcome.INVALID); }
}
