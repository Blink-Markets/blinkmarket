// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Vm} from "./ProtocolBase.sol";
import {MockUSDC} from "./MockUSDC.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {MockYieldVault} from "../../src/protocol/MockYieldVault.sol";

// Reads the time through a call: a local copy of block.timestamp can go stale after vm.warp under viaIR.
contract Clock {
    function now_() external view returns (uint256) { return block.timestamp; }
}

contract DecimalsToken is ERC20("Other", "OTHER") {
    uint8 private immutable _digits;

    constructor(uint8 digits) { _digits = digits; }

    function decimals() public view override returns (uint8) { return _digits; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
}

contract MockYieldVaultTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    event ReserveFunded(address indexed from, uint256 assets);
    event Skimmed(uint256 assets);
    event Accrued(uint256 interest, uint256 managed, uint256 reserve);

    uint256 internal constant USDC = 1_000_000; // one whole unit of the 6-decimal asset
    uint256 internal constant SHARE = 1e18;
    uint256 internal constant RATE = 4e16; // 4% a year
    uint256 internal constant YEAR = 365 days;
    address internal constant BURN = 0x000000000000000000000000000000000000dEaD;

    MockUSDC internal usdc;
    Clock internal clock;
    MockYieldVault internal vault;
    address internal alice = address(0xA11CE);
    address internal bob = address(0xB0B);

    function setUp() public {
        vm.chainId(84532);
        vm.warp(1_000_000);
        usdc = new MockUSDC();
        clock = new Clock();
        vault = _deploy(RATE, 1 * USDC, 100 * USDC);
    }

    // ---- helpers

    // A failed creation still uses a nonce, so every attempt approves the address it will get.
    function _approveNext(uint256 assets) internal {
        usdc.approve(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), assets);
    }

    function _deploy(uint256 rate, uint256 seed, uint256 reserve) internal returns (MockYieldVault v) {
        usdc.mint(address(this), seed + reserve);
        _approveNext(seed + reserve);
        v = new MockYieldVault(usdc, rate, seed, reserve);
    }

    function _fund(MockYieldVault v, address who, uint256 assets) internal {
        usdc.mint(who, assets);
        vm.prank(who);
        usdc.approve(address(v), type(uint256).max);
    }

    function _deposit(MockYieldVault v, address who, uint256 assets) internal returns (uint256 shares) {
        _fund(v, who, assets);
        vm.prank(who);
        shares = v.deposit(assets, who);
    }

    function _warp(uint256 seconds_) internal { vm.warp(clock.now_() + seconds_); }

    function _price(MockYieldVault v) internal view returns (uint256) { return v.convertToAssets(1e36); }

    function eq(uint256 a, uint256 b) internal pure { require(a == b, "uint mismatch"); }

    // ---- the plan's list

    function test_firstDepositGivesExactlyTwentyWholeShares() public {
        uint256 shares = _deposit(vault, alice, 20 * USDC);
        eq(shares, 20 * SHARE);
        eq(vault.balanceOf(alice), 20 * SHARE);
        eq(vault.convertToAssets(SHARE), USDC);
    }

    function test_thirtyDaysAtFourPercent() public {
        _deposit(vault, alice, 5_000 * USDC);
        _warp(30 days);
        eq(vault.convertToAssets(SHARE), 1_003_287); // 1.00328767 rounded down
        uint256 shares = _deposit(vault, bob, 20 * USDC);
        require(shares > 19.934e18 && shares < 19.935e18, "deposit shares");
    }

    function test_reserveOfOneHundredLastsAboutHalfAYear() public {
        _deposit(vault, alice, 5_000 * USDC);
        _warp(182 days);
        require(vault.totalAssets() < 5_101 * USDC, "reserve not spent yet");
        _warp(1 days);
        eq(vault.totalAssets(), 5_101 * USDC); // the whole reserve paid out, to the base unit
        uint256 flat = _price(vault);
        _warp(400 days);
        eq(_price(vault), flat);
        eq(vault.totalAssets(), 5_101 * USDC);
        vault.fundReserve(0);
        eq(vault.reserve(), 0);
    }

    function test_fundingAnEmptyReserveDoesNotPayForTheDryTime() public {
        MockYieldVault v = _deploy(RATE, 1 * USDC, 0);
        _deposit(v, alice, 5_000 * USDC);
        _warp(400 days);
        uint256 before = v.totalAssets();
        eq(before, 5_001 * USDC);
        _fund(v, bob, 50 * USDC);
        vm.prank(bob);
        v.fundReserve(50 * USDC);
        eq(v.totalAssets(), before);
        eq(v.reserve(), 50 * USDC);
        _warp(1 days);
        require(v.totalAssets() > before, "interest resumes");
    }

    function test_aTopUpAfterADryDayPaysNothingForThePast() public { _topUpAfterDry(1 days); }

    function testFuzz_aTopUpAfterTheReserveRanDryPaysNothingForThePast(uint256 dry) public {
        _topUpAfterDry(1 days + dry % (2_000 days));
    }

    function _topUpAfterDry(uint256 dry) internal {
        MockYieldVault v = _deploy(RATE, 1 * USDC, 1); // one base unit of reserve runs out at once
        _deposit(v, alice, 100 * USDC); // 101 managed: 0.128 of a base unit a second
        _warp(dry);
        _fund(v, bob, 50 * USDC);
        vm.prank(bob);
        v.fundReserve(50 * USDC);
        uint256 before = v.totalAssets();
        // Seven seconds earn 0.9 of a base unit, so any fraction kept from the dry time would show.
        _warp(7);
        eq(v.totalAssets(), before);
    }

    function test_aPlainTransferDoesNotMoveThePriceAndSkimBurnsIt() public {
        _deposit(vault, alice, 5_000 * USDC);
        uint256 price = _price(vault);
        usdc.mint(address(vault), 1_000 * USDC);
        eq(_price(vault), price);
        eq(vault.totalAssets(), 5_001 * USDC);
        vm.expectEmit(false, false, false, true);
        emit Skimmed(1_000 * USDC);
        vault.skim();
        eq(usdc.balanceOf(BURN), 1_000 * USDC);
        eq(usdc.balanceOf(address(vault)), 5_001 * USDC + 100 * USDC); // the reserve stays
        eq(vault.reserve(), 100 * USDC);
        eq(_price(vault), price);
        vm.expectRevert(MockYieldVault.NothingToSkim.selector);
        vault.skim();
    }

    function test_skimRevertsWhenThereIsNothingToSend() public {
        vm.expectRevert(MockYieldVault.NothingToSkim.selector);
        vault.skim();
    }

    // A confiscation: tokens leave the vault without a call to it.
    function test_skimOfAVaultShortOfItsBooksRevertsNothingToSkim() public {
        vm.prank(address(vault));
        require(usdc.transfer(alice, 1), "transfer");
        vm.expectRevert(MockYieldVault.NothingToSkim.selector);
        vault.skim();
    }

    function test_everyBookingEmitsAccrued() public {
        _deposit(vault, alice, 5_000 * USDC); // 5,001 managed
        _warp(30 days); // 16.441643 of interest
        vm.expectEmit(false, false, false, true);
        emit Accrued(16_441_643, 5_017_441_643, 83_558_357);
        vault.fundReserve(0);

        _fund(vault, bob, 20 * USDC);
        _warp(30 days);
        uint256 managed = vault.totalAssets();
        uint256 left = vault.reserve();
        vm.expectEmit(false, false, false, true);
        emit Accrued(managed - 5_017_441_643, managed, left);
        vm.prank(bob);
        vault.deposit(20 * USDC, bob);

        uint256 booked = managed + 20 * USDC;
        _warp(30 days);
        managed = vault.totalAssets();
        left = vault.reserve();
        vm.expectEmit(false, false, false, true);
        emit Accrued(managed - booked, managed, left);
        vm.prank(bob);
        vault.redeem(SHARE, bob, bob);
    }

    function test_aCallThatBooksNoInterestEmitsNoAccrued() public {
        _fund(vault, alice, 10 * USDC);
        vm.recordLogs();
        vault.fundReserve(0); // no time has passed
        vm.prank(alice);
        vault.deposit(10 * USDC, alice);
        _warp(1); // 11 managed earn under one base unit a second
        vault.fundReserve(0);
        _expectNoAccrued();

        _warp(3_000 * YEAR);
        vault.fundReserve(0); // books the whole reserve
        vm.getRecordedLogs();
        _warp(30 days);
        vault.fundReserve(0); // an empty reserve books nothing
        _expectNoAccrued();
    }

    function _expectNoAccrued() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            require(logs[i].topics[0] != Accrued.selector, "Accrued on a no-op");
        }
    }

    function test_theConstructorRefusesAnAssetWithoutSixDecimals() public {
        uint8[3] memory digits = [5, 7, 18];
        for (uint256 i; i < 3; ++i) {
            DecimalsToken token = new DecimalsToken(digits[i]);
            token.mint(address(this), 1 * USDC);
            token.approve(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), 1 * USDC);
            vm.expectRevert(MockYieldVault.WrongDecimals.selector);
            new MockYieldVault(token, RATE, 1 * USDC, 0);
        }
    }

    function test_aLargeDepositAfterALongIdleTimeEarnsNothingForTheIdleTime() public {
        MockYieldVault v = _deploy(RATE, 1, 100 * USDC); // one base unit managed
        _warp(300 days);
        _deposit(v, alice, 1_000 * USDC);
        eq(v.totalAssets(), 1_000 * USDC + 1);
        _warp(1);
        require(v.totalAssets() <= 1_000 * USDC + 2, "paid for the idle time");
    }

    function test_hundredBookingsOneSecondApartEqualOneBooking() public {
        MockYieldVault one = _deploy(RATE, 1 * USDC, 100 * USDC);
        MockYieldVault many = _deploy(RATE, 1 * USDC, 100 * USDC);
        _deposit(one, alice, 100 * USDC); // 101 managed: 0.128 of a base unit a second
        _deposit(many, alice, 100 * USDC);
        for (uint256 i; i < 100; ++i) {
            _warp(1);
            many.fundReserve(0);
        }
        uint256 a = one.totalAssets();
        uint256 b = many.totalAssets();
        require(a > 101 * USDC, "no interest at all");
        require(b >= a && b <= a + 1, "bookings differ");
    }

    function test_aBlacklistedAddressReceivesSharesButCannotRedeemToItself() public {
        _fund(vault, alice, 10 * USDC);
        usdc.setBlacklisted(bob, true);
        vm.prank(alice);
        vault.deposit(10 * USDC, bob);
        eq(vault.balanceOf(bob), 10 * SHARE);
        vm.expectRevert(MockUSDC.Blacklisted.selector);
        vm.prank(bob);
        vault.redeem(10 * SHARE, bob, bob);
        vm.prank(bob);
        eq(vault.redeem(10 * SHARE, alice, bob), 10 * USDC); // to another address it works
    }

    // Accepted for a testnet: the vault cannot react, so everything in it is stuck while it is blacklisted.
    function test_aBlacklistedVaultIsStuckUntilItIsTakenOffTheList() public {
        uint256 shares = _deposit(vault, alice, 10 * USDC);
        usdc.mint(address(vault), 1);
        usdc.setBlacklisted(address(vault), true);
        vm.expectRevert(MockUSDC.Blacklisted.selector);
        vm.prank(alice);
        vault.redeem(shares, alice, alice);
        _fund(vault, bob, 1 * USDC);
        vm.expectRevert(MockUSDC.Blacklisted.selector);
        vm.prank(bob);
        vault.deposit(1 * USDC, bob);
        vm.expectRevert(MockUSDC.Blacklisted.selector);
        vault.skim();
        usdc.setBlacklisted(address(vault), false);
        vm.prank(alice);
        eq(vault.redeem(shares, alice, alice), 10 * USDC);
    }

    function test_theConstructorRefusesAWrongChainAZeroSeedAndARateAbove100Percent() public {
        usdc.mint(address(this), 1_000 * USDC);
        vm.chainId(1);
        _approveNext(1_000 * USDC);
        vm.expectRevert(MockYieldVault.WrongChain.selector);
        new MockYieldVault(usdc, RATE, 1 * USDC, 0);
        vm.chainId(84532);
        _approveNext(1_000 * USDC);
        vm.expectRevert(MockYieldVault.InvalidParams.selector);
        new MockYieldVault(usdc, RATE, 0, 100 * USDC);
        _approveNext(1_000 * USDC);
        vm.expectRevert(MockYieldVault.InvalidParams.selector);
        new MockYieldVault(usdc, 1e18 + 1, 1 * USDC, 0);
        _approveNext(1_000 * USDC);
        MockYieldVault full = new MockYieldVault(usdc, 1e18, 1 * USDC, 0); // exactly 100% is allowed
        eq(full.rateWad(), 1e18);
    }

    // ---- more

    function test_theSeedSharesGoToTheBurnAddressAndTheSharesHave18Decimals() public view {
        eq(vault.decimals(), 18);
        eq(vault.balanceOf(BURN), SHARE);
        eq(vault.totalSupply(), SHARE);
        eq(vault.balanceOf(address(this)), 0);
        eq(vault.reserve(), 100 * USDC);
        eq(vault.totalAssets(), 1 * USDC);
        eq(usdc.balanceOf(address(vault)), 101 * USDC);
        eq(vault.lastAccrualAt(), clock.now_());
        eq(vault.rateWad(), RATE);
        require(vault.asset() == address(usdc), "asset");
        require(keccak256(bytes(vault.name())) == keccak256("Blink Test USDC Vault"), "name");
        require(keccak256(bytes(vault.symbol())) == keccak256("tvUSDC"), "symbol");
    }

    function test_theConstructorMovesTheSeedAndTheReserveFromTheDeployer() public {
        uint256 before = usdc.balanceOf(address(this));
        MockYieldVault v = _deploy(RATE, 3 * USDC, 4 * USDC);
        eq(usdc.balanceOf(address(this)), before);
        eq(usdc.balanceOf(address(v)), 7 * USDC);
        eq(v.reserve(), 4 * USDC);
        eq(v.totalAssets(), 3 * USDC);
        eq(v.balanceOf(BURN), 3 * SHARE);
    }

    function test_theConstructorEmitsTheReserveFundingSoTheEventsAddUp() public {
        usdc.mint(address(this), 7 * USDC);
        _approveNext(7 * USDC);
        vm.expectEmit(true, false, false, true);
        emit ReserveFunded(address(this), 4 * USDC);
        new MockYieldVault(usdc, RATE, 3 * USDC, 4 * USDC);
    }

    function test_theReserveAndTheTotalAssetsAddUpToTheBalanceBeforeAnyoneBooks() public {
        _deposit(vault, alice, 5_000 * USDC); // 5,001 managed
        _warp(200 days); // 4% of 5,001 for 200 days is about 109.6: more than the 100 in the reserve
        eq(vault.totalAssets(), 5_101 * USDC);
        eq(vault.reserve(), 0); // nothing is booked yet, and the 100 is already paid out
        eq(vault.totalAssets() + vault.reserve(), usdc.balanceOf(address(vault)));
    }

    function test_theReserveFundingEmitsAndDoesNotMoveThePrice() public {
        _deposit(vault, alice, 5_000 * USDC);
        _warp(10 days);
        uint256 price = _price(vault);
        _fund(vault, bob, 40 * USDC);
        vm.expectEmit(true, false, false, true);
        emit ReserveFunded(bob, 40 * USDC);
        vm.prank(bob);
        vault.fundReserve(40 * USDC);
        eq(_price(vault), price);
        eq(vault.reserve() + (vault.totalAssets() - 5_001 * USDC), 140 * USDC);
    }

    function test_aWithdrawalBooksTheInterestFirstAndTheDriftStaysWithTheRest() public {
        _fund(vault, bob, 1_000 * USDC); // with the first 100, more than both intervals pay
        vm.prank(bob);
        vault.fundReserve(1_000 * USDC);
        _deposit(vault, alice, 5_000 * USDC);
        _deposit(vault, bob, 5_000 * USDC);
        _warp(100 days);
        uint256 price = _price(vault);
        uint256 total = vault.totalAssets();
        uint256 bobShares = vault.balanceOf(bob);
        vm.prank(bob);
        uint256 out = vault.redeem(bobShares, bob, bob);
        require(_price(vault) >= price, "price fell on a redemption");
        require(vault.totalAssets() + out <= total + 1 && vault.totalAssets() + out + 1 >= total, "assets moved");
        price = _price(vault); // after the redemption, whose rounding moves it too
        total = vault.totalAssets();
        _warp(100 days);
        require(_price(vault) > price, "interest stopped");
        uint256 due = total * RATE * 100 days / (1e18 * YEAR);
        uint256 paid = vault.totalAssets() - total;
        require(paid >= due && paid <= due + 1, "the second interval earned something else"); // the carried fraction
        uint256 aliceShares = vault.balanceOf(alice);
        vm.prank(alice);
        vault.redeem(aliceShares, alice, alice); // the rest can leave too
    }

    function test_previewsEqualTheResultsWhileInterestIsPending() public {
        _deposit(vault, alice, 5_000 * USDC);
        _warp(10 days);
        require(vault.totalAssets() > 5_001 * USDC, "no interest pending");
        _fund(vault, bob, 1_000_000 * USDC);

        uint256 expected = vault.previewDeposit(100 * USDC);
        vm.prank(bob);
        eq(vault.deposit(100 * USDC, bob), expected);

        _warp(1 days);
        expected = vault.previewMint(7 * SHARE);
        uint256 balance = usdc.balanceOf(bob);
        vm.prank(bob);
        eq(vault.mint(7 * SHARE, bob), expected);
        eq(balance - usdc.balanceOf(bob), expected);

        _warp(1 days);
        expected = vault.previewWithdraw(50 * USDC);
        balance = vault.balanceOf(bob);
        vm.prank(bob);
        eq(vault.withdraw(50 * USDC, bob, bob), expected);
        eq(balance - vault.balanceOf(bob), expected);

        _warp(1 days);
        expected = vault.previewRedeem(3 * SHARE);
        balance = usdc.balanceOf(bob);
        vm.prank(bob);
        eq(vault.redeem(3 * SHARE, bob, bob), expected);
        eq(usdc.balanceOf(bob) - balance, expected);
    }

    function test_everyoneTogetherNeverClaimsMoreThanTheTotalAssets() public {
        _deposit(vault, alice, 4_321_987_654);
        _deposit(vault, bob, 1_234_567);
        _warp(77 days);
        _deposit(vault, address(0xCA), 999_999_999);
        _warp(123 days);
        uint256 claims = vault.convertToAssets(vault.balanceOf(alice)) + vault.convertToAssets(vault.balanceOf(bob))
            + vault.convertToAssets(vault.balanceOf(address(0xCA))) + vault.convertToAssets(vault.balanceOf(BURN));
        require(claims <= vault.totalAssets(), "claims above the total");
        require(claims + 4 >= vault.totalAssets(), "claims far below the total"); // each rounds down by under one unit
    }

    // ---- the fuzz test

    struct Ghost {
        int256 net; // seed + deposits - withdrawals, counted from the token flows; interest is on top of it
        uint256 reserveIn; // everything ever put into the reserve
        uint256 stray; // donations not yet skimmed
        uint256 price;
        uint256 slack; // relative rounding allowance, in WAD, one term per call that rounds
    }

    Ghost internal g;
    address[2] internal holders = [address(0x1111), address(0x2222)];

    function testFuzz_allEntryPointsKeepThePriceTheBalanceAndTheSolvencyInOrder(uint256 seed) public {
        uint256 rate = [uint256(4e16), 4e16, 5e17, 1e18][seed % 4];
        uint256 reserve0 = (seed >> 4) % 3 == 0 ? 20 * USDC : 1_000_000 * USDC;
        uint256 seed0 = USDC + ((seed >> 8) % (100 * USDC));
        MockYieldVault v = _deploy(rate, seed0, reserve0);
        uint256 start = clock.now_();
        g = Ghost(int256(seed0), reserve0, 0, _price(v), 0);
        uint256 price0 = g.price;
        for (uint256 i; i < 40; ++i) {
            seed = uint256(keccak256(abi.encode(seed)));
            _step(v, seed % 8, seed >> 8);
            _check(v);
        }
        // The price is at most what compounding the rate for the whole time gives, with the rounding of every call.
        uint256 cap = price0 * _exp(rate * (clock.now_() - start) / YEAR) / 1e18 + 1;
        require(g.price <= cap + cap * g.slack / 1e18, "price above the rate");
        _drain(v);
    }

    function _step(MockYieldVault v, uint256 kind, uint256 r) internal {
        address h = holders[(r >> 128) % 2];
        r = r % (1 << 128);
        uint256 ta = v.totalAssets();
        if (kind <= 4) g.slack += 1e18 / (ta + 1) + 1;
        if (kind == 0) {
            uint256 assets = r % (400 * USDC);
            _fund(v, h, assets);
            vm.prank(h);
            v.deposit(assets, h);
            g.net += int256(assets);
        } else if (kind == 1) {
            uint256 shares = r % (400 * SHARE);
            _fund(v, h, v.previewMint(shares));
            vm.prank(h);
            g.net += int256(v.mint(shares, h));
        } else if (kind == 2) {
            uint256 assets = r % (v.maxWithdraw(h) + 1);
            vm.prank(h);
            v.withdraw(assets, h, h);
            g.net -= int256(assets);
        } else if (kind == 3) {
            uint256 shares = r % (v.balanceOf(h) + 1);
            vm.prank(h);
            g.net -= int256(v.redeem(shares, h, h));
        } else if (kind == 4) {
            uint256 assets = r % 2 == 0 ? r % (50 * USDC) : r % (1_000 * USDC);
            _fund(v, h, assets);
            vm.prank(h);
            v.fundReserve(assets);
            g.reserveIn += assets;
        } else if (kind == 5) {
            uint256 assets = r % (100 * USDC);
            usdc.mint(address(v), assets);
            g.stray += assets;
        } else if (kind == 6) {
            if (g.stray == 0) {
                vm.expectRevert(MockYieldVault.NothingToSkim.selector);
                v.skim();
            } else {
                uint256 burned = usdc.balanceOf(BURN);
                v.skim();
                eq(usdc.balanceOf(BURN) - burned, g.stray);
                g.stray = 0;
            }
        } else {
            _warp(r % 30 days);
        }
    }

    function _check(MockYieldVault v) internal {
        uint256 price = _price(v);
        require(price >= g.price, "price fell");
        g.price = price;

        uint256 total = v.totalAssets();
        int256 interest = int256(total) - g.net;
        require(interest >= 0, "negative interest");
        require(uint256(interest) <= g.reserveIn, "interest above what the reserve held");
        uint256 left = g.reserveIn - uint256(interest);
        uint256 balance = usdc.balanceOf(address(v));
        // The balance covers the assets and what is left of the reserve, and nothing else is in it but strays.
        require(int256(balance) == int256(total) + int256(left) + int256(g.stray), "balance");
        eq(v.reserve(), left);

        uint256 claims = v.convertToAssets(v.balanceOf(BURN));
        for (uint256 i; i < 2; ++i) {
            uint256 mine = v.convertToAssets(v.balanceOf(holders[i]));
            require(mine <= balance, "a holder claims more than the vault has");
            require(v.maxWithdraw(holders[i]) <= mine, "maxWithdraw above the claim");
            claims += mine;
        }
        require(claims <= total, "all holders and the seed claim more than the total");
        require(v.convertToAssets(v.totalSupply()) <= total, "the supply claims more than the total");
    }

    // Every holder can leave, and what remains still covers the reserve.
    function _drain(MockYieldVault v) internal {
        for (uint256 i; i < 2; ++i) {
            address h = holders[i];
            uint256 shares = v.balanceOf(h);
            vm.prank(h);
            g.net -= int256(v.redeem(shares, h, h));
            _check(v);
        }
        require(usdc.balanceOf(address(v)) >= v.reserve(), "the reserve is not covered");
    }

    // e^x for x in WAD, from its series (x stays below 2).
    function _exp(uint256 x) internal pure returns (uint256 sum) {
        uint256 term = 1e18;
        sum = 1e18;
        for (uint256 n = 1; n < 40; ++n) {
            term = term * x / 1e18 / n;
            sum += term;
        }
        sum += 1; // the series is cut off, and each term rounds down
    }
}
