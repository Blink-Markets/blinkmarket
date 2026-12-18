// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UnitHarness} from "./UnitHarness.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Outcome, Role} from "../../src/protocol/BlinkTypes.sol";

/// @notice The next generation's collateral: an 18-decimal share of a vault over a 6-decimal asset.
contract VaultCollateralTest is UnitHarness {
    function setUp() public override {
        super.setUp();
        _setUpOn(_newVault(0, 0), 5 * 1e18);
    }

    // The stage's acceptance test: one outcome share at 43% costs exactly 0.43 shares, plus the fee.
    function test_oneOutcomeShareAt4300BpsCostsFortyThreeHundredthsOfAShare() public {
        uint256 id = _create(creator, 10);
        _open(id);
        uint256 takerBefore = col.balanceOf(taker);
        uint256 makerFreeBefore = markets.makerFree(maker);
        IBlinkMarkets.Quote memory q = _quote(id, taker, 0, 1, 4300);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, markets.hashQuote(q));
        vm.expectEmit(true, true, true, true);
        emit QuoteFilled(id, markets.hashQuote(q), maker, taker, 0, 1, 4300, 0.43e18, 0.57e18, 0.0043e18);
        vm.prank(taker);
        markets.fillQuote(q, abi.encodePacked(r, s, v));
        eq(takerBefore - col.balanceOf(taker), 0.4343e18);
        eq(makerFreeBefore - markets.makerFree(maker), 0.57e18);
        eq(markets.feePool(id), 0.0043e18);
        eq(markets.getMarket(id).escrowMicros, 1e18);
    }

    function testFuzz_aFillCostsPriceOfTheUnitPerShare(uint64 rawQuantity, uint16 rawPrice) public {
        uint64 quantity = rawQuantity % 100 + 1;
        uint16 price = rawPrice % 9999 + 1;
        uint256 id = _create(creator, 100);
        _open(id);
        uint256 takerBefore = col.balanceOf(taker);
        uint256 makerFreeBefore = markets.makerFree(maker);
        _fill(id, taker, 1, quantity, price);
        uint256 takerCost = uint256(quantity) * price * 1e18 / 10_000;
        eq(takerBefore - col.balanceOf(taker), takerCost + takerCost / 100);
        eq(makerFreeBefore - markets.makerFree(maker), uint256(quantity) * 1e18 - takerCost);
        eq(markets.feePool(id), takerCost / 100);
    }

    // Credit is the market's largest payout counted in credit units, capped: 5 shares to the unit here.
    function test_creditCountsTheLargestPayoutInCreditUnits() public {
        uint64[4] memory pairs = [uint64(4), 5, 20, 250];
        uint32[4] memory credit = [uint32(0), 1, 4, 50];
        for (uint256 i; i < pairs.length; ++i) {
            address who = _role(address(uint160(uint256(keccak256(abi.encode("credit creator", i))))), Role.CREATOR);
            uint256 id = _create(who, pairs[i]);
            _open(id);
            _unchallenged(id, Outcome.YES);
            eq(registry.creditOf(who, Role.CREATOR), credit[i]);
        }
    }

    // One whole market, from the fills to the last claim. Returns what every address holds at the end.
    function _wholeMarket() private returns (uint256[12] memory held) {
        uint256 id = _create(creator, 100);
        _open(id);
        _fill(id, taker, 0, 11, 6001);
        _fill(id, otherTaker, 1, 7, 3033);
        _fill(id, taker, 1, 3, 4001);
        _unchallenged(id, Outcome.YES);
        vm.prank(keeper);
        markets.distributeFees(id);
        vm.prank(taker);
        markets.redeem(id);
        vm.prank(maker);
        markets.redeem(id);
        vm.prank(otherTaker);
        markets.redeem(id);
        uint256 free = markets.makerFree(maker);
        vm.prank(maker);
        markets.withdrawMaker(free);
        vm.warp(token.clock() + 8 days);
        vm.prank(juror);
        jurors.claimRewards();
        address[12] memory list = _everyone();
        for (uint256 i; i < list.length; ++i) held[i] = col.balanceOf(list[i]);
        eq(_totalHeld(), given); // no share was lost or made
        eq(col.balanceOf(address(markets)), 0);
    }

    // The vault's price rises during the market. Every payout is in shares, so none of them moves.
    function test_aWholeMarketOnAVaultThatPaysFourPercentPaysTheSameShares() public {
        uint256[12] memory flat = _wholeMarket();

        _setUpOn(_newVault(0.04e18, 1_000e6), 5e18);
        uint256 priceBefore = shareVault.convertToAssets(1e18);
        uint256[12] memory paying = _wholeMarket();
        require(shareVault.convertToAssets(1e18) > priceBefore, "the vault's price did not rise");
        for (uint256 i; i < paying.length; ++i) eq(paying[i], flat[i]);

        // Afterwards every participant turns its shares into the asset, and gets at least what a vault paying nothing would give.
        address[8] memory participants = [creator, maker, taker, otherTaker, proposer, juror, keeper, treasury];
        for (uint256 i; i < participants.length; ++i) {
            uint256 owned = col.balanceOf(participants[i]);
            uint256 expected = shareVault.previewRedeem(owned);
            vm.prank(participants[i]);
            uint256 got = shareVault.redeem(owned, participants[i], participants[i]);
            eq(got, expected);
            require(got > owned / 1e12, "no interest on the shares");
            eq(shareAsset.balanceOf(participants[i]), got);
        }
        require(shareAsset.balanceOf(address(shareVault)) >= shareVault.totalAssets() + shareVault.reserve(), "the vault owes more than it holds");
    }
}
