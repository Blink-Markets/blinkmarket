// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UnitHarness, DecimalToken} from "./UnitHarness.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {GenerationAddresses, Outcome} from "../../src/protocol/BlinkTypes.sol";

/// @notice The contracts count in the unit of their collateral: 10^decimals(), at 4 to 18 decimals.
contract CollateralUnitTest is UnitHarness {
    bytes4 private constant INVALID_COLLATERAL = bytes4(keccak256("InvalidCollateral()"));

    function _marketsArgs(uint8 decimals) private returns (GenerationAddresses memory a) {
        a.collateral = address(new DecimalToken(decimals));
        a.markets = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        a.registry = address(1);
        a.jurors = address(2);
        a.resolution = address(3);
    }

    function test_unitIsTenToTheDecimalsOfTheCollateral() public {
        uint8[6] memory decimals = [uint8(4), 5, 6, 8, 12, 18];
        for (uint256 i; i < decimals.length; ++i) {
            BlinkMarkets m = new BlinkMarkets(_marketsArgs(decimals[i]));
            eq(m.UNIT(), 10 ** uint256(decimals[i]));
        }
    }

    function test_collateralsOutsideFourToEighteenDecimalsAreRefused() public {
        uint8[6] memory bad = [uint8(0), 1, 3, 19, 36, 255];
        for (uint256 i; i < bad.length; ++i) {
            GenerationAddresses memory a = _marketsArgs(bad[i]);
            vm.expectRevert(INVALID_COLLATERAL);
            new BlinkMarkets(a);
        }
    }

    // A fill costs the taker price/10,000 of the unit per outcome share, and the maker the rest. The taker pays a fee of
    // feeBps on its cost, and the maker one on the notional.
    function test_aFillCostsTheSameFractionOfTheUnitAtEveryDecimals() public {
        uint8[3] memory decimals = [uint8(4), 6, 18];
        for (uint256 i; i < decimals.length; ++i) {
            uint256 u = 10 ** uint256(decimals[i]);
            _setUpOn(new DecimalToken(decimals[i]), 100 * u);
            uint256 id = _create(creator, 10);
            _open(id);
            uint256 takerBefore = col.balanceOf(taker);
            uint256 makerFreeBefore = markets.makerFree(maker);
            _fill(id, taker, 0, 3, 4300);
            uint256 takerCost = 3 * 43 * u / 100; // 3 shares at 43% of the unit
            uint256 fee = takerCost / 100; // above the floor of a thousandth of the unit at every decimals
            uint256 makerFee = 3 * u * p.feeBps * p.makerFeeShareBps / 100_000_000; // 0.25% of the notional
            eq(takerBefore - col.balanceOf(taker), takerCost + fee);
            eq(makerFreeBefore - markets.makerFree(maker), 3 * u - takerCost + makerFee);
            eq(markets.feePool(id), fee + makerFee);
            eq(markets.getMarket(id).escrowMicros, 3 * u);
        }
    }

    // A winning outcome share pays one unit, and an INVALID market refunds what each side paid for its shares.
    function test_redemptionPaysOneUnitPerWinningShareAtEveryDecimals() public {
        uint8[3] memory decimals = [uint8(4), 6, 18];
        Outcome[3] memory outcomes = [Outcome.YES, Outcome.NO, Outcome.INVALID];
        for (uint256 i; i < decimals.length; ++i) {
            for (uint256 j; j < outcomes.length; ++j) {
                _setUpOn(new DecimalToken(decimals[i]), 100 * 10 ** uint256(decimals[i]));
                _redeemAfter(outcomes[j]);
            }
        }
    }

    function _redeemAfter(Outcome outcome) private {
        uint256 id = _create(creator, 10);
        _open(id);
        _fill(id, taker, 0, 7, 6000); // the taker holds 7 YES and the maker 7 NO
        if (outcome == Outcome.INVALID) _timeout(id);
        else _unchallenged(id, outcome);
        uint256 takerBefore = col.balanceOf(taker);
        uint256 makerBefore = col.balanceOf(maker);
        vm.prank(taker);
        markets.redeem(id);
        vm.prank(maker);
        markets.redeem(id);
        uint256 takerGot = col.balanceOf(taker) - takerBefore;
        uint256 makerGot = col.balanceOf(maker) - makerBefore;
        if (outcome == Outcome.YES) {
            eq(takerGot, 7 * unit);
            eq(makerGot, 0);
        } else if (outcome == Outcome.NO) {
            eq(takerGot, 0);
            eq(makerGot, 7 * unit);
        } else {
            eq(takerGot, 7 * 6000 * (unit / 10_000)); // 7 shares at 60% of the unit
            eq(makerGot, 7 * unit - takerGot);
        }
        eq(markets.getMarket(id).escrowMicros, 0);
    }
}
