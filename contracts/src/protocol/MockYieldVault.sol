// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @notice Testnet stand-in for an interest-bearing vault. No owner, no pause, no upgrade.
/// The price only rises, at a fixed rate plus at most one base unit of rounding per call, paid from a reserve.
/// Transfers into the vault never move it.
/// @dev Assumptions about the asset, meant to be Circle's testnet USDC:
/// - It can be upgraded and paused, and it has a blacklist. While it is paused, or the vault is blacklisted,
///   deposits, withdrawals, top-ups and skim revert and the funds are stuck; the vault has no way to react.
/// - It takes no transfer fee and does not rebase: either would break the accounting.
/// - Nothing takes it out of the vault. If the balance fell below the managed assets plus the reserve, the
///   price would not show it, whoever leaves last might not be paid in full, and skim has nothing to send.
contract MockYieldVault is ERC4626 {
    using SafeERC20 for IERC20;

    error WrongChain();
    error InvalidParams();
    error NothingToSkim();
    error WrongDecimals();

    event ReserveFunded(address indexed from, uint256 assets);
    event Skimmed(uint256 assets);
    /// @notice `interest` moved from the reserve to the managed assets. `managed` and `reserve` are the amounts
    /// after that, before the call's own deposit, withdrawal or top-up.
    event Accrued(uint256 interest, uint256 managed, uint256 reserve);

    address public constant BURN = 0x000000000000000000000000000000000000dEaD;
    uint256 private constant WAD = 1e18;
    uint256 private constant YEAR = 365 days;

    uint256 public immutable rateWad; // interest per year on the managed assets; it compounds at each booking
    uint256 public lastAccrualAt;
    uint256 private _managed;
    uint256 private _reserve; // as of lastAccrualAt; reserve() takes off the interest due since
    // The part of a base unit that the last booking left over, scaled by WAD * YEAR. Without it, interest that is
    // below one base unit per call would never be paid.
    uint256 private _carry;

    constructor(IERC20 asset_, uint256 rateWad_, uint256 seedAssets, uint256 reserveAssets)
        ERC20("Blink Test USDC Vault", "tvUSDC")
        ERC4626(asset_)
    {
        if (block.chainid != 84532) revert WrongChain();
        if (seedAssets == 0 || rateWad_ > WAD) revert InvalidParams();
        if (IERC20Metadata(address(asset_)).decimals() != 6) revert WrongDecimals(); // for 18-decimal shares
        rateWad = rateWad_;
        lastAccrualAt = block.timestamp;
        asset_.safeTransferFrom(msg.sender, address(this), seedAssets + reserveAssets);
        // The seed's shares earn like any others, so their part of the reserve is never redeemed.
        _mint(BURN, _convertToShares(seedAssets, Math.Rounding.Floor));
        _managed = seedAssets;
        _reserve = reserveAssets;
        emit ReserveFunded(msg.sender, reserveAssets);
    }

    /// @dev The managed assets plus the interest due, never the token balance.
    function totalAssets() public view override returns (uint256) {
        return _managed + _pending();
    }

    /// @notice What is left to pay interest with; when it is empty the price stops rising. The balance of the
    /// token is totalAssets() + reserve() + whatever arrived outside this accounting.
    function reserve() public view returns (uint256) {
        return _reserve - _pending();
    }

    /// @notice Anyone may add to the reserve. It does not move the price.
    function fundReserve(uint256 assets) external {
        _accrue(); // first, so that the time the reserve was empty is not paid for after the top-up
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), assets);
        _reserve += assets;
        emit ReserveFunded(msg.sender, assets);
    }

    /// @notice Sends assets that arrived outside this accounting to the burn address.
    function skim() external {
        uint256 balance = IERC20(asset()).balanceOf(address(this));
        uint256 accounted = _managed + _reserve;
        if (balance <= accounted) revert NothingToSkim();
        uint256 stray = balance - accounted;
        IERC20(asset()).safeTransfer(BURN, stray);
        emit Skimmed(stray);
    }

    function _due() private view returns (uint256) {
        return _managed * rateWad * (block.timestamp - lastAccrualAt) + _carry;
    }

    function _pending() private view returns (uint256) {
        return Math.min(_due() / (WAD * YEAR), _reserve);
    }

    function _accrue() private {
        uint256 due = _due();
        uint256 interest = Math.min(due / (WAD * YEAR), _reserve);
        // An empty reserve pays nothing for the past, so no fraction is kept for a later top-up.
        _carry = interest == _reserve ? 0 : due % (WAD * YEAR);
        lastAccrualAt = block.timestamp; // also when the interest is 0: the time must not be paid for twice
        _reserve -= interest;
        _managed += interest;
        if (interest != 0) emit Accrued(interest, _managed, _reserve);
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override {
        _accrue();
        _managed += assets;
        super._deposit(caller, receiver, assets, shares);
    }

    function _withdraw(address caller, address receiver, address owner, uint256 assets, uint256 shares)
        internal
        override
    {
        _accrue();
        _managed -= assets;
        super._withdraw(caller, receiver, owner, assets, shares);
    }

    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }
}
