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

    function test_feeRoundingConservesPool() public {
        feeBps = 1;
        _setUpOn(new DecimalToken(6), 100 * SIX);
        uint256 id = _create(creator, 100);
        _open(id);
        uint256 before = col.balanceOf(taker);
        _fill(id, taker, 0, 1, 101);
        eq(before - col.balanceOf(taker), 10_101); // the cost of 10,100, and a fee of 1 that rounds 1.01 down
        eq(markets.feePool(id), 1);
        _unchallenged(id, Outcome.YES);
        uint256 creatorBefore = col.balanceOf(creator);
        uint256 proposerBefore = col.balanceOf(proposer);
        uint256 jurorsBefore = col.balanceOf(address(jurors));
        uint256 treasuryBefore = col.balanceOf(treasury);
        vm.prank(keeper);
        markets.distributeFees(id);
        // All five shares floor to zero, so the treasury receives the one base unit.
        eq(col.balanceOf(creator), creatorBefore);
        eq(col.balanceOf(proposer), proposerBefore);
        eq(col.balanceOf(address(jurors)), jurorsBefore);
        eq(col.balanceOf(keeper), 0);
        eq(col.balanceOf(treasury) - treasuryBefore, 1);
        eq(markets.feePool(id), 0);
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
        eq(paid, 21 * SIX);
        eq(held, paid + fees + bond + markets.makerFree(maker));
        eq(col.balanceOf(address(markets)), markets.makerFree(maker));
        uint256 free = markets.makerFree(maker);
        vm.prank(maker);
        markets.withdrawMaker(free);
        eq(col.balanceOf(address(markets)), 0);
    }

    function _redeem(uint256 id, address who, Outcome outcome) private returns (uint256 payout) {
        (uint256 yes, uint256 no) = markets.getPosition(id, who);
        payout = outcome == Outcome.YES ? yes * SIX : outcome == Outcome.NO ? no * SIX : (yes + no) * SIX / 2;
        uint256 before = col.balanceOf(who);
        vm.prank(who);
        markets.redeem(id);
        eq(col.balanceOf(who) - before, payout);
    }

    function test_redeemPaysYes() public { _redeemOutcome(Outcome.YES); }
    function test_redeemPaysNo() public { _redeemOutcome(Outcome.NO); }
    function test_redeemPaysInvalid() public { _redeemOutcome(Outcome.INVALID); }
}
