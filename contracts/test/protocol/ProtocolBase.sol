// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {BlinkFaucet} from "../../src/protocol/BlinkFaucet.sol";
import {BlinkToken} from "../../src/protocol/BlinkToken.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockUSDC} from "./MockUSDC.sol";
import {MockYieldVault} from "../../src/protocol/MockYieldVault.sol";
import {FixedPriceSource} from "../../src/protocol/FixedPriceSource.sol";
import {BlinkRegistry} from "../../src/protocol/BlinkRegistry.sol";
import {BlinkJurors} from "../../src/protocol/BlinkJurors.sol";
import {BlinkMarkets} from "../../src/protocol/BlinkMarkets.sol";
import {BlinkResolution} from "../../src/protocol/BlinkResolution.sol";
import {Params, GenerationAddresses} from "../../src/protocol/BlinkTypes.sol";

// One whole unit of collateral: one vault share, which has 18 decimals.
uint256 constant ONE = 1e18;
// The smallest collateral amount that tests write, a millionth of ONE.
uint256 constant MICRO = ONE / 1e6;

interface Vm {
    struct Log { bytes32[] topics; bytes data; address emitter; }
    function record() external;
    function accesses(address) external returns (bytes32[] memory reads, bytes32[] memory writes);
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory);
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function warp(uint256) external;
    function roll(uint256) external;
    function chainId(uint256) external;
    function etch(address, bytes calldata) external;
    function expectRevert() external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectEmit(bool, bool, bool, bool) external;
    function expectCall(address, bytes calldata, uint64) external;
    function getNonce(address) external view returns (uint64);
    function computeCreateAddress(address, uint256) external pure returns (address);
}

// Reads the time through a call: a local copy of block.timestamp can go stale after vm.warp under viaIR.
// The return type is the one of the token's clock(), which the suites used before.
contract Clock {
    function now_() external view returns (uint48) { return uint48(block.timestamp); }
}

abstract contract ProtocolBase {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    // The attack cost is the stake that carries a level-0 round: a tenth of the stake's value at the 20% level-0 quorum.
    // At 5 shares per token that is half the stake in tokens, what the cost was when it was half of all stake at 1 share
    // per token, so the fixtures keep their security capacity without changing the stake literals that carry vote weights.
    uint256 internal constant TOKEN_PRICE_MICROS = 5 * ONE;
    BlinkFaucet internal faucet;
    // The collateral is a share of a vault over a 6-decimal asset. Its rate is 0, so that balances stay exact.
    MockUSDC internal asset;
    MockYieldVault internal vault;
    IERC20 internal shares;
    BlinkToken internal token;
    // What a juror stakes: the platform token for now.
    IERC20 internal stakeToken;
    Clock internal clock;
    FixedPriceSource internal priceSource;
    address internal treasury;

    function setUp() public virtual {
        vm.chainId(84532);
        vm.warp(1_000_000);
        faucet = new BlinkFaucet();
        asset = new MockUSDC();
        asset.mint(address(this), 1e6);
        asset.approve(vm.computeCreateAddress(address(this), vm.getNonce(address(this))), 1e6);
        vault = new MockYieldVault(asset, 0, 1e6, 0);
        shares = IERC20(address(vault));
        token = faucet.token();
        stakeToken = IERC20(address(token));
        clock = new Clock();
        priceSource = new FixedPriceSource(TOKEN_PRICE_MICROS);
        treasury = actor("treasury");
    }

    // Test values satisfying every Params invariant (shares sum 10000, maxRounds <= 4, min windows <= windows).
    function defaultParams() internal pure returns (Params memory p) {
        p.registrationFee = 10 * ONE;
        p.minRoleStake = 100 * ONE;
        p.roleExitCooldown = 1 days;
        p.feeBps = 100;
        p.treasuryShareBps = 3000;
        p.creatorShareBps = 2500;
        p.resolutionShareBps = 1500;
        p.jurorShareBps = 1500;
        p.bountyShareBps = 1500;
        p.keeperTipBps = 500;
        p.creationBondBps = 500;
        p.proposerBondBps = 500;
        p.challengeBondBps = 500;
        p.jurorBondCutBps = 2000;
        p.maxCreditDiscountBps = 5000;
        p.creditDiscountStepBps = 100;
        p.creditMultiplierStepBps = 500;
        p.maxCreditMultiplierBps = 40_000;
        p.creatorExposureMultiple = 50_000;
        p.creationWindow = [uint64(1 hours), 4 hours, 1 days];
        p.maxMarketDuration = [uint64(30 days), 60 days, 90 days];
        p.firstUseExtraWindow = 1 hours;
        p.resultChallengeWindow = [uint64(1 hours), 4 hours, 1 days];
        p.minResultChallengeWindow = [uint64(10 minutes), 30 minutes, 1 hours];
        p.challengeWindowStepSeconds = 60;
        p.commitSeconds = 1 hours;
        p.revealSeconds = 1 hours;
        p.appealSeconds = 1 hours;
        p.maxRounds = 3;
        p.quorumBps = [uint16(2000), 3000, 4000, 5000];
        p.nonRevealSlashBps = 1000;
        p.incoherentSlashBps = 500;
        p.roleSlashBps = 1000;
        p.jurorUnstakeCooldown = 2 days;
        p.securityMultipleBps = 20_000;
        p.maxMarketPairs = 10_000;
        p.maxTakerShares = 500;
        p.maxFillShares = 100;
        p.creditHalfLife = 30 days;
        p.creditUnit = 100 * ONE;
        p.creditGainCap = 50;
        p.creditLossMultiplier = 3;
        p.classCCreditThreshold = 10;
        p.roundCreditThreshold = [uint32(0), 5, 10, 20];
        p.phaseInFinalizedMarkets = 3;
        p.importDiscountBps = 5000;
        p.replayAllowed = true;
        // Zero so the balance assertions of most suites stay exact; KeeperReward.t.sol and the invariant handler set it.
        p.keeperReward = 0;
        p.minTakerFee = ONE / 1_000;
        p.makerFeeShareBps = 2_500;
    }

    // Addresses of a generation whose four contracts the deployer creates next, in order
    // registry, jurors, markets, resolution (nonce n..n+3).
    function predictGeneration(address deployer, address previous) internal view returns (GenerationAddresses memory a) {
        uint64 n = vm.getNonce(deployer);
        a.registry = vm.computeCreateAddress(deployer, n);
        a.jurors = vm.computeCreateAddress(deployer, n + 1);
        a.markets = vm.computeCreateAddress(deployer, n + 2);
        a.resolution = vm.computeCreateAddress(deployer, n + 3);
        a.collateral = address(shares);
        a.token = address(stakeToken);
        a.priceSource = address(priceSource);
        a.treasury = treasury;
        a.previousRegistry = previous;
    }

    function fundedActor(string memory label) internal returns (address who) {
        who = actor(label);
        claimAs(who);
    }

    function deployGeneration(Params memory p, address previous) internal returns (
        BlinkRegistry registry, BlinkJurors jurors, BlinkMarkets markets, BlinkResolution resolution
    ) {
        GenerationAddresses memory a = predictGeneration(address(this), previous);
        registry = new BlinkRegistry(p, a);
        jurors = new BlinkJurors(a);
        markets = new BlinkMarkets(a);
        resolution = new BlinkResolution(a);
    }

    function approveSharesAs(address who, address spender) internal {
        vm.prank(who);
        shares.approve(spender, type(uint256).max);
    }

    function actor(string memory label) internal pure returns (address) {
        return address(uint160(uint256(keccak256(bytes(label)))));
    }

    // The platform token's grant of 1,000 for `who`, which is what a juror stakes for now.
    function fundStake(address who) internal {
        vm.prank(who);
        faucet.claim();
    }

    // Moves time on until the stake grant of `who` may be claimed again.
    function waitForStakeGrant(address who) internal {
        if (faucet.nextClaimAt(who) > clock.now_()) vm.warp(faucet.nextClaimAt(who));
    }

    // 1,000 of the asset turned into shares.
    function fundCollateral(address who) internal {
        asset.mint(who, 1_000e6);
        vm.startPrank(who);
        asset.approve(address(vault), type(uint256).max);
        vault.deposit(1_000e6, who);
        vm.stopPrank();
    }

    function claimAs(address who) internal {
        fundCollateral(who);
        fundStake(who);
    }

    function eq(uint256 a, uint256 b) internal pure {
        require(a == b, "uint mismatch");
    }
}
