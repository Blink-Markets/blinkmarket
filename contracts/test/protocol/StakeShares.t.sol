// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UnitHarness} from "./UnitHarness.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";

/// @notice Jurors stake the vault shares that the markets pay in, so the security bound compares shares with shares.
/// This suite runs with the presets' security multiple of 20,000.
contract StakeSharesTest is UnitHarness {
    function setUp() public override {
        super.setUp();
        securityBps = 20_000;
        _setUpOn(_newVault(0.04e18, 1_000e6), 5e18);
    }

    function test_fourThousandSharesStakedLeaveRoomForTwoHundredPairs() public {
        eq(jurors.totalStaked(), 4_000 * unit);
        eq(jurors.attackCostMicros(), 400 * unit);
        _assertRoomForExactly200Pairs();
    }

    // MockYieldVault does not count what is sent to it, so a donation leaves its price where it was.
    function test_theBoundIsTheSameAtAnySharePrice() public {
        uint256 start = shareVault.convertToAssets(unit);
        _assertRoomForExactly200Pairs();

        vm.warp(clock.now_() + 180 days);
        uint256 later = shareVault.convertToAssets(unit);
        require(later > start, "the share price did not rise");
        _assertRoomForExactly200Pairs();

        uint256 price = shareVault.convertToAssets(unit);
        shareAsset.mint(address(shareVault), 1_000e6);
        eq(shareVault.convertToAssets(unit), price);
        _assertRoomForExactly200Pairs();
    }

    // 201 pairs do not fit and 200 do. The market then times out, so that the next check starts with nothing open.
    function _assertRoomForExactly200Pairs() private {
        IBlinkMarkets.CreateArgs memory args = IBlinkMarkets.CreateArgs(
            templateId, keccak256(abi.encode(++serial)), "fixture://spec", false,
            clock.now_() + 3 days, clock.now_() + 4 days, clock.now_() + 6 days, 201
        );
        vm.expectRevert(BlinkMarkets.SecurityBoundExceeded.selector);
        vm.prank(creator);
        markets.createMarket(args);
        uint256 id = _create(creator, 200);
        eq(markets.openPayoutTotal(), 200 * unit);
        _timeout(id);
        eq(markets.openPayoutTotal(), 0);
    }
}
