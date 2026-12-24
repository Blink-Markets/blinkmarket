// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {UnitHarness} from "./UnitHarness.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Outcome, Role} from "../../src/protocol/BlinkTypes.sol";

/// @notice The next generation's collateral: an 18-decimal share of a vault over a 6-decimal asset.
contract VaultCollateralTest is UnitHarness {
    event MakerFeeCharged(uint256 indexed marketId, address indexed maker, uint256 fee);

    function setUp() public override {
        super.setUp();
        _setUpOn(_newVault(0, 0), 5 * 1e18);
    }

    // The stage's acceptance test: one outcome share at 43% costs exactly 0.43 shares, plus the fee. The maker pays 0.25% of
    // the notional on top of its 0.57 shares.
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
        eq(makerFreeBefore - markets.makerFree(maker), 0.5725e18);
        eq(markets.feePool(id), 0.0068e18);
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
        uint256 takerFee = takerCost / 100 > 1e15 ? takerCost / 100 : 1e15; // the floor is a thousandth of a share
        uint256 makerFee = uint256(quantity) * 1e18 * 100 * 2_500 / 100_000_000;
        eq(takerBefore - col.balanceOf(taker), takerCost + takerFee);
        eq(makerFreeBefore - markets.makerFree(maker), uint256(quantity) * 1e18 - takerCost + makerFee);
        eq(markets.feePool(id), takerFee + makerFee);
    }

    // Credit is the market's payout counted in credit units, capped: 5 shares to the unit here. A market earns the payout
    // that the fees of others cover, up to its maxPayout: filling it at 50% makes the fees 1.5% of the payout times 200.
    function test_creditCountsThePayoutInCreditUnits() public {
        uint64[4] memory pairs = [uint64(4), 5, 20, 250];
        uint32[4] memory credit = [uint32(0), 1, 4, 50];
        for (uint256 i; i < pairs.length; ++i) {
            address who = _role(address(uint160(uint256(keccak256(abi.encode("credit creator", i))))), Role.CREATOR);
            uint256 id = _create(who, pairs[i]);
            _open(id);
            for (uint64 left = pairs[i]; left != 0;) {
                uint64 fill = left > 100 ? 100 : left;
                _fill(id, taker, 0, fill, 5000);
                left -= fill;
            }
            eq(markets.creditBasis(id), uint256(pairs[i]) * 1e18);
            _unchallenged(id, Outcome.YES);
            eq(registry.creditOf(who, Role.CREATOR), credit[i]);
        }
    }

    // The credit basis is 200 times the fees that others paid, capped at the maxPayout. With a credit unit of 5 shares, a
    // market counts when its basis reaches 5e18 exactly: 4 shares at 37.5% pay 0.015 and 0.01 shares of fees, 0.025 in all.
    function test_aMarketCountsWhenItsBasisReachesOneCreditUnit() public {
        address who = _role(actor("creator at the unit"), Role.CREATOR);
        uint256 id = _create(who, 100);
        _open(id);
        _fill(id, taker, 0, 4, 3750);
        eq(markets.feesPaidBy(id, taker), 0.015e18);
        eq(markets.feesPaidBy(id, maker), 0.01e18);
        eq(markets.outsideFees(id), 0.025e18);
        eq(markets.creditBasis(id), 5e18);
        uint256 before = markets.finalizedCount();
        _unchallenged(id, Outcome.YES);
        eq(markets.finalizedCount(), before + 1);
        eq(registry.creditOf(who, Role.CREATOR), 1);
    }

    function test_aMarketJustBelowOneCreditUnitCountsForNothing() public {
        address who = _role(actor("creator below the unit"), Role.CREATOR);
        uint256 id = _create(who, 100);
        _open(id);
        _fill(id, taker, 0, 4, 3749); // 0.0149960 and 0.01 shares of fees
        eq(markets.outsideFees(id), 0.024996e18);
        eq(markets.creditBasis(id), 4.9992e18);
        uint256 before = markets.finalizedCount();
        _unchallenged(id, Outcome.YES);
        eq(markets.finalizedCount(), before);
        eq(registry.creditOf(who, Role.CREATOR), 0);
    }

    // However large the fees, the basis stops at the market's maxPayout, which is pairs * 1e18.
    function test_theCreditBasisStopsAtTheMaxPayout() public {
        uint256 id = _create(creator, 2);
        _open(id);
        _fill(id, taker, 0, 2, 5000); // 0.015 shares of fees, times 200, is 3 shares
        eq(markets.outsideFees(id), 0.015e18);
        eq(markets.creditBasis(id), 2e18);
    }

    // Fees under the floor still cost a thousandth of a share a fill: 1 share at 1 bps costs 0.0001 and pays 0.001.
    function test_theFeeFloorAppliesToASmallFill() public {
        uint256 id = _create(creator, 10);
        _open(id);
        uint256 takerBefore = col.balanceOf(taker);
        uint256 makerFreeBefore = markets.makerFree(maker);
        IBlinkMarkets.Quote memory q = _quote(id, taker, 0, 1, 1);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, markets.hashQuote(q));
        vm.expectEmit(true, true, true, true);
        emit QuoteFilled(id, markets.hashQuote(q), maker, taker, 0, 1, 1, 0.0001e18, 0.9999e18, 0.001e18);
        vm.prank(taker);
        markets.fillQuote(q, abi.encodePacked(r, s, v));
        eq(takerBefore - col.balanceOf(taker), 0.0011e18);
        eq(markets.feesPaidBy(id, taker), 0.001e18); // 1% of the cost would be 0.000001
        eq(makerFreeBefore - markets.makerFree(maker), 0.9999e18 + 0.0025e18);
        eq(markets.feePool(id), 0.0035e18);
    }

    // The floor is the parameter, not a constant: with 0.007 of a share as Params.minTakerFee, a 1 bp fill of 1 share pays it.
    function test_theFeeFloorIsTheParameter() public {
        minTakerFeeOverride = 0.007e18;
        _setUpOn(_newVault(0, 0), 5 * 1e18);
        uint256 id = _create(creator, 10);
        _open(id);
        uint256 takerBefore = col.balanceOf(taker);
        _fill(id, taker, 0, 1, 1);
        eq(takerBefore - col.balanceOf(taker), 0.0001e18 + 0.007e18);
        eq(markets.feesPaidBy(id, taker), 0.007e18);
        eq(markets.feePool(id), 0.007e18 + 0.0025e18); // the maker's 0.25% of the notional is in the pool too
    }

    // The floor and the percentage cross at 10% of a share: a thousandth of a share is 1% of 0.1.
    function test_theFeeFloorGivesWayToThePercentageAtTenPercent() public {
        uint256 id = _create(creator, 10);
        _open(id);
        _fill(id, taker, 0, 1, 999);
        eq(markets.feesPaidBy(id, taker), 0.001e18); // 1% of 0.0999 is 0.000999
        _fill(id, taker, 0, 1, 1000);
        eq(markets.feesPaidBy(id, taker), 0.002e18); // 0.001, and 1% of 0.1 is the same
        _fill(id, taker, 0, 1, 1001);
        eq(markets.feesPaidBy(id, taker), 0.002e18 + 0.001001e18);
    }

    // The maker also pays 0.25% of the notional, 0.025 shares for 10, from its free balance, and the fill needs all of it.
    function test_theMakerPaysItsShareOfTheFeeOnTheNotional() public {
        uint256 id = _create(creator, 20);
        _open(id);
        uint256 makerFreeBefore = markets.makerFree(maker);
        IBlinkMarkets.Quote memory q = _quote(id, taker, 0, 10, 6000);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, markets.hashQuote(q));
        vm.expectEmit(true, true, false, true);
        emit MakerFeeCharged(id, maker, 0.025e18);
        vm.prank(taker);
        markets.fillQuote(q, abi.encodePacked(r, s, v));
        eq(makerFreeBefore - markets.makerFree(maker), 4e18 + 0.025e18);
        eq(markets.feesPaidBy(id, maker), 0.025e18);
        eq(markets.feesPaidBy(id, taker), 0.06e18);
        eq(markets.feePool(id), 0.085e18);

        // One base unit short of the cost and the fee reverts; the exact amount fills.
        uint256 free = markets.makerFree(maker);
        uint256 needed = 4e18 + 0.025e18;
        vm.prank(maker);
        markets.withdrawMaker(free - needed + 1);
        IBlinkMarkets.Quote memory q2 = _quote(id, taker, 0, 10, 6000);
        (v, r, s) = vm.sign(MAKER_KEY, markets.hashQuote(q2));
        vm.expectRevert(bytes4(keccak256("InsufficientMakerBalance()")));
        vm.prank(taker);
        markets.fillQuote(q2, abi.encodePacked(r, s, v));
        vm.prank(maker);
        markets.depositMaker(1);
        vm.prank(taker);
        markets.fillQuote(q2, abi.encodePacked(r, s, v));
        eq(markets.makerFree(maker), 0);
    }

    // An INVALID market gives each side back what it paid for its shares, not half a unit a share: the taker 7 at 60.01%
    // and 3 at 40.01% on the other side, the other taker 7 at 30.33%, the maker the rest of the 17 units it minted.
    function test_anInvalidMarketRefundsEachSideItsExactCost() public {
        uint256 id = _create(creator, 100);
        _open(id);
        _fill(id, taker, 0, 7, 6001);
        _fill(id, taker, 1, 3, 4001);
        _fill(id, otherTaker, 1, 7, 3033);
        uint256 takerCost = 7 * 0.6001e18 + 3 * 0.4001e18;
        uint256 otherCost = 7 * 0.3033e18;
        uint256 makerCost = 17e18 - takerCost - otherCost;
        eq(markets.positionCost(id, taker), takerCost);
        eq(markets.positionCost(id, otherTaker), otherCost);
        eq(markets.positionCost(id, maker), makerCost);
        _timeout(id);
        uint256 takerBefore = col.balanceOf(taker);
        uint256 otherBefore = col.balanceOf(otherTaker);
        uint256 makerBefore = col.balanceOf(maker);
        vm.prank(taker);
        markets.redeem(id);
        vm.prank(otherTaker);
        markets.redeem(id);
        vm.prank(maker);
        markets.redeem(id);
        eq(col.balanceOf(taker) - takerBefore, takerCost);
        eq(col.balanceOf(otherTaker) - otherBefore, otherCost);
        eq(col.balanceOf(maker) - makerBefore, makerCost);
        eq(markets.getMarket(id).escrowMicros, 0);
        // Nothing is left that the market should not hold: the fees go out, and what stays is the maker's free balance.
        vm.prank(keeper);
        markets.distributeFees(id);
        eq(markets.feePool(id), 0);
        eq(col.balanceOf(address(markets)), markets.makerFree(maker));
        uint256 free = markets.makerFree(maker);
        vm.prank(maker);
        markets.withdrawMaker(free);
        eq(col.balanceOf(address(markets)), 0);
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

    // The security bound compares like with like when the price counts in shares: 40,000 tokens at 5 shares and a 20%
    // quorum cost 20,000 shares to attack, which at a multiple of 2 covers exactly one market at the configured cap.
    function test_aMarketAtTheConfiguredCapFitsTheSecurityBoundExactly() public {
        for (uint256 i; i < 36; ++i) {
            address donor = address(uint160(uint256(keccak256(abi.encode("bound donor", i)))));
            vm.startPrank(donor);
            faucet.claim();
            token.transfer(juror, 1000e18);
            vm.stopPrank();
        }
        vm.prank(juror);
        jurors.stake(36_000e18);
        eq(jurors.attackCostMicros(), 20_000e18);
        uint256 id = _create(creator, p.maxMarketPairs);
        eq(markets.openPayoutTotal(), 10_000e18);
        eq(markets.getMarket(id).maxPairs, 10_000);
        IBlinkMarkets.CreateArgs memory a = _args(1);
        vm.expectRevert(BlinkMarkets.SecurityBoundExceeded.selector);
        vm.prank(creator);
        markets.createMarket(a);
    }

    // A price source that still counts in 6 decimals makes the bound 10^12 times too small: not even one pair opens.
    function test_aSixDecimalPriceOnSharesBlocksEveryMarket() public {
        tokenPriceOverride = 5e6;
        _setUpOn(_newVault(0, 0), 5 * 1e18);
        IBlinkMarkets.CreateArgs memory a = _args(1);
        vm.expectRevert(BlinkMarkets.SecurityBoundExceeded.selector);
        vm.prank(creator);
        markets.createMarket(a);
    }
}
