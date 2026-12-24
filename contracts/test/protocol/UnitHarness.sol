// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ProtocolBase} from "./ProtocolBase.sol";
import {MockUSDC} from "./MockUSDC.sol";
import {MockYieldVault} from "../../src/protocol/MockYieldVault.sol";
import {FixedPriceSource} from "../../src/protocol/FixedPriceSource.sol";
import {BlinkRegistry} from "../../src/protocol/BlinkRegistry.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Params, GenerationAddresses, Role, QuestionClass, Outcome} from "../../src/protocol/BlinkTypes.sol";

/// @notice A plain token with the decimals the test asks for.
contract DecimalToken is ERC20("Decimal token", "DEC") {
    uint8 private immutable _decimals;

    constructor(uint8 decimals_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @notice A whole generation on a collateral of the test's choice, whatever the base uses.
/// Every amount is a multiple of `unit`, the base units in one whole unit of that collateral.
abstract contract UnitHarness is ProtocolBase {
    uint256 internal constant MAKER_KEY = 0xA11CE;
    bytes32 internal constant EVIDENCE = keccak256("evidence");

    IERC20Metadata internal col;
    uint256 internal unit;
    // Everything `_give` handed out, so that a test can check that the generation neither loses nor makes any.
    uint256 internal given;
    MockUSDC internal shareAsset;
    MockYieldVault internal shareVault;

    uint16 internal feeBps = 100; // set before `_setUpOn`
    uint16 internal makerShareBps = 2_500; // set before `_setUpOn`
    Params internal p;
    BlinkRegistry internal registry;
    BlinkJurors internal jurors;
    BlinkMarkets internal markets;
    BlinkResolution internal resolution;
    address internal creator;
    address internal maker;
    address internal taker;
    address internal otherTaker;
    address internal proposer;
    address internal juror;
    address internal keeper;
    bytes32 internal templateId;
    uint256 internal serial;
    uint256 internal tokenPriceOverride; // when set, the next generation's token price in base units
    uint256 internal minTakerFeeOverride; // when set, the next generation's fee floor in base units

    event QuoteFilled(
        uint256 indexed marketId, bytes32 indexed digest, address maker, address indexed taker,
        uint8 side, uint64 quantity, uint16 priceBps, uint256 takerCost, uint256 makerCost, uint256 fee
    );

    /// @dev An 18-decimal share of a vault over a 6-decimal asset, as the next generation's collateral.
    function _newVault(uint256 rateWad, uint256 reserveAssets) internal returns (MockYieldVault) {
        shareAsset = new MockUSDC();
        shareAsset.mint(address(this), 1e6 + reserveAssets);
        shareAsset.approve(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), 1e6 + reserveAssets);
        shareVault = new MockYieldVault(shareAsset, rateWad, 1e6, reserveAssets);
        return shareVault;
    }

    /// @dev Exactly `amount` base units of the collateral for `who`.
    function _give(address who, uint256 amount) internal {
        given += amount;
        if (address(col) == address(shareVault)) {
            uint256 assets = shareVault.previewMint(amount);
            shareAsset.mint(who, assets);
            vm.startPrank(who);
            shareAsset.approve(address(shareVault), assets);
            shareVault.mint(amount, who);
            vm.stopPrank();
        } else {
            DecimalToken(address(col)).mint(who, amount);
        }
    }

    function _addresses(IERC20Metadata collateral, uint256 tokenPrice) internal returns (GenerationAddresses memory a) {
        FixedPriceSource source = new FixedPriceSource(tokenPrice);
        a = predictGeneration(address(this), address(0));
        a.collateral = address(collateral);
        a.priceSource = address(source);
    }

    /// @dev A new generation on `collateral`, with the four amounts of `defaultParams()` rescaled to its unit.
    function _setUpOn(IERC20Metadata collateral, uint256 creditUnit) internal {
        col = collateral;
        unit = 10 ** collateral.decimals();
        given = 0;
        p = defaultParams();
        p.feeBps = feeBps;
        p.makerFeeShareBps = makerShareBps;
        p.registrationFee = 10 * unit;
        p.minRoleStake = 100 * unit;
        p.creditUnit = creditUnit;
        p.minTakerFee = minTakerFeeOverride != 0 ? minTakerFeeOverride : unit / 1_000; // a thousandth of a unit, as in the base
        GenerationAddresses memory a = _addresses(collateral, tokenPriceOverride != 0 ? tokenPriceOverride : 5 * unit);
        registry = new BlinkRegistry(p, a);
        jurors = new BlinkJurors(a);
        markets = new BlinkMarkets(a);
        resolution = new BlinkResolution(a);
        creator = _role(actor("creator"), Role.CREATOR);
        maker = _role(vm.addr(MAKER_KEY), Role.MAKER);
        taker = _role(actor("taker"), Role.TAKER);
        otherTaker = _role(actor("otherTaker"), Role.TAKER);
        proposer = _role(actor("proposer"), Role.PROPOSER);
        keeper = actor("keeper");
        _stakeJuror(actor("juror"));
        vm.prank(maker);
        markets.depositMaker(600 * unit);
        templateId = markets.registerTemplate(QuestionClass.A_COMPUTABLE, EVIDENCE, "fixture://template");
    }

    function _role(address who, Role role) internal returns (address) {
        _give(who, 1_000 * unit);
        vm.startPrank(who);
        col.approve(address(registry), type(uint256).max);
        registry.register();
        registry.joinRole(role, p.minRoleStake);
        col.approve(address(markets), type(uint256).max);
        col.approve(address(resolution), type(uint256).max);
        vm.stopPrank();
        return who;
    }

    // The juror's token stake carries the security bound: 4,000 tokens, the faucet's 1,000 from four accounts.
    function _stakeJuror(address who) internal {
        juror = who;
        // A second generation in one test finds the faucet's interval still running.
        if (faucet.nextClaimAt(who) > token.clock()) vm.warp(faucet.nextClaimAt(who));
        _give(who, p.registrationFee);
        vm.startPrank(who);
        col.approve(address(registry), type(uint256).max);
        registry.register();
        faucet.claim();
        token.approve(address(jurors), type(uint256).max);
        vm.stopPrank();
        for (uint256 i; i < 3; ++i) {
            address donor = address(uint160(uint256(keccak256(abi.encode("donor", i)))));
            vm.startPrank(donor);
            faucet.claim();
            token.transfer(who, 1000e18);
            vm.stopPrank();
        }
        vm.prank(who);
        jurors.stake(4000e18);
    }

    function _args(uint64 pairs) internal returns (IBlinkMarkets.CreateArgs memory) {
        return IBlinkMarkets.CreateArgs(
            templateId, keccak256(abi.encode(++serial)), "fixture://spec", false,
            token.clock() + 3 days, token.clock() + 4 days, token.clock() + 6 days, pairs
        );
    }

    function _create(address by, uint64 pairs) internal returns (uint256 id) {
        IBlinkMarkets.CreateArgs memory args = _args(pairs);
        vm.prank(by);
        id = markets.createMarket(args);
    }

    function _open(uint256 id) internal {
        vm.warp(markets.getMarket(id).openAt);
        markets.open(id);
    }

    function _quote(uint256 id, address who, uint8 side, uint64 quantity, uint16 price)
        internal returns (IBlinkMarkets.Quote memory)
    {
        return IBlinkMarkets.Quote(
            id, markets.getMarket(id).specHash, maker, who, side, quantity, price,
            token.clock(), token.clock() + 30, ++serial, markets.makerEpoch(maker)
        );
    }

    function _fill(uint256 id, address who, uint8 side, uint64 quantity, uint16 price) internal {
        IBlinkMarkets.Quote memory q = _quote(id, who, side, quantity, price);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(MAKER_KEY, markets.hashQuote(q));
        vm.prank(who);
        markets.fillQuote(q, abi.encodePacked(r, s, v));
    }

    function _unchallenged(uint256 id, Outcome outcome) internal {
        vm.warp(markets.getMarket(id).closeAt);
        vm.prank(proposer);
        resolution.propose(id, outcome, EVIDENCE, "fixture://evidence");
        vm.warp(token.clock() + p.resultChallengeWindow[0]);
        resolution.finalizeUnchallenged(id);
    }

    function _timeout(uint256 id) internal {
        vm.warp(markets.getMarket(id).hardDeadline);
        resolution.finalizeTimeout(id);
    }

    /// @dev The collateral held by every address a generation's money can sit at.
    function _everyone() internal view returns (address[12] memory list) {
        list = [creator, maker, taker, otherTaker, proposer, juror, keeper, treasury,
            address(registry), address(jurors), address(markets), address(resolution)];
    }

    function _totalHeld() internal view returns (uint256 total) {
        address[12] memory list = _everyone();
        for (uint256 i; i < list.length; ++i) total += col.balanceOf(list[i]);
    }
}
