// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Stands in for Circle's USDC on a local chain: 6 decimals, open minting, and a blacklist that stops
/// transfers from and to an address. Never deployed to a public network.
contract MockUSDC is ERC20("USDC", "USDC") {
    error Blacklisted();
    mapping(address => bool) public blacklisted;

    function decimals() public pure override returns (uint8) { return 6; }
    function mint(address to, uint256 amount) external { _mint(to, amount); }
    function setBlacklisted(address who, bool on) external { blacklisted[who] = on; }
    function _update(address from, address to, uint256 value) internal override {
        if (blacklisted[from] || blacklisted[to]) revert Blacklisted();
        super._update(from, to, value);
    }
}
