// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ProtocolScenario} from "./Lifecycle.t.sol";
import {ONE, Vm} from "./ProtocolBase.sol";
import {IBlinkMarkets} from "../../src/protocol/interfaces/IBlinkMarkets.sol";
import {Params, Role, Outcome} from "../../src/protocol/BlinkTypes.sol";

interface VmJson {
    function readFile(string calldata path) external view returns (string memory);
    function parseJsonUint(string calldata json, string calldata key) external pure returns (uint256);
    function parseJsonUintArray(string calldata json, string calldata key) external pure returns (uint256[] memory);
    function parseJsonIntArray(string calldata json, string calldata key) external pure returns (int256[] memory);
    function parseJsonString(string calldata json, string calldata key) external pure returns (string memory);
    function keyExistsJson(string calldata json, string calldata key) external view returns (bool);
    function toString(uint256 value) external pure returns (string memory);
}

/// Replays the steps of the reference model (packages/mechanism-model/src/positions.ts) and compares every amount.
contract PositionVectorsTest is ProtocolScenario {
    VmJson private constant json = VmJson(address(vm));
    string private constant FILE = "../packages/mechanism-model/vectors/position-steps.json";
    uint256 private constant ACCOUNTS = 5;
    bytes32 private constant MERGED = keccak256("PositionMerged(uint256,address,uint256,uint256,uint256,uint256)");
    bytes32 private constant SOLD = keccak256(
        "PositionSold(uint256,bytes32,address,address,uint8,uint64,uint16,uint256,uint256,uint256,uint256)"
    );

    struct Step {
        uint256 action; uint256 maker; uint256 taker; uint256 side; uint256 quantity; uint256 priceBps; uint256 minCost;
        string error; uint256[] takerMerge; uint256[] makerMerge; uint256 refundOnlyLeft;
        uint256 escrow; uint256 feePool; uint256 openPairs; int256[] takerAfter; int256[] makerAfter;
    }

    string private data;
    uint256 private id;
    uint256[ACCOUNTS] private walletAtStart;

    function _params() internal pure override returns (Params memory q) {
        q = defaultParams();
        q.maxTakerShares = 10;
        q.maxFillShares = 5;
    }

    function setUp() public override {
        super.setUp();
        data = json.readFile(FILE);
        // The file and this suite must speak of the same generation.
        eq(json.parseJsonUint(data, ".params.unit"), markets.UNIT());
        eq(json.parseJsonUint(data, ".params.maxTakerShares"), p.maxTakerShares);
        eq(json.parseJsonUint(data, ".params.maxFillShares"), p.maxFillShares);
        eq(json.parseJsonUint(data, ".params.feeBps"), p.feeBps);
        eq(json.parseJsonUint(data, ".params.makerFeeShareBps"), p.makerFeeShareBps);
        eq(json.parseJsonUint(data, ".params.minTakerFee"), p.minTakerFee);
    }

    function test_scenario0() public { _replay(0, 40); }
    function test_scenario1() public { _replay(1, 40); }
    function test_scenario2() public { _replay(2, 40); }
    function test_scenario3() public { _replay(3, 40); }
    function test_scenario4() public { _replay(4, 40); }
    function test_scenario5() public { _replay(5, 40); }
    function test_scenario6MeetsEachLimitExactly() public { _replay(6, 14); }

    function _key(uint256 account) private pure returns (uint256) { return 0x5EED + account; }

    function _replay(uint256 scenario, uint256 count) private {
        string memory at = string.concat(".scenarios[", json.toString(scenario), "].");
        _begin(json.parseJsonUintArray(data, string.concat(at, "deposits")));
        for (uint256 i; i < count; ++i) _step(_load(string.concat(at, "steps[", json.toString(i), "].")));
        // No step of the file is left out.
        require(!json.keyExistsJson(data, string.concat(at, "steps[", json.toString(count), "]")), "steps left over");
        _settle(Outcome(json.parseJsonUint(data, string.concat(at, "outcome"))),
            json.parseJsonUintArray(data, string.concat(at, "payouts")));
    }

    function _begin(uint256[] memory deposits) private {
        for (uint256 i; i < ACCOUNTS; ++i) {
            address who = _role(vm.addr(_key(i)), Role.MAKER);
            vm.prank(who); registry.joinRole(Role.TRADER, p.minRoleStake);
            walletAtStart[i] = shares.balanceOf(who);
            vm.prank(who); markets.depositMaker(deposits[i]);
        }
        id = _create(uint64(json.parseJsonUint(data, ".params.maxPairs")));
        _open(id);
    }

    function _load(string memory at) private view returns (Step memory s) {
        s.action = _uint(at, "action"); s.maker = _uint(at, "maker"); s.taker = _uint(at, "taker");
        s.side = _uint(at, "side"); s.quantity = _uint(at, "quantity"); s.priceBps = _uint(at, "priceBps");
        s.minCost = _uint(at, "minCost"); s.refundOnlyLeft = _uint(at, "refundOnlyLeft");
        s.escrow = _uint(at, "escrow"); s.feePool = _uint(at, "feePool"); s.openPairs = _uint(at, "openPairs");
        s.error = json.parseJsonString(data, string.concat(at, "error"));
        s.takerMerge = json.parseJsonUintArray(data, string.concat(at, "takerMerge"));
        s.makerMerge = json.parseJsonUintArray(data, string.concat(at, "makerMerge"));
        s.takerAfter = json.parseJsonIntArray(data, string.concat(at, "takerAfter"));
        s.makerAfter = json.parseJsonIntArray(data, string.concat(at, "makerAfter"));
    }

    function _uint(string memory at, string memory field) private view returns (uint256) {
        return json.parseJsonUint(data, string.concat(at, field));
    }

    function _step(Step memory s) private {
        address taker_ = vm.addr(_key(s.taker));
        address maker_ = vm.addr(_key(s.maker));
        (IBlinkMarkets.Quote memory q,) =
            _quoteAt(id, _key(s.maker), taker_, uint8(s.side), uint64(s.quantity), uint16(s.priceBps));
        q.action = uint8(s.action);
        q.minCost = s.minCost;
        bytes memory signature = _signed(_key(s.maker), q);
        bool refused = bytes(s.error).length != 0;
        vm.recordLogs();
        if (refused) vm.expectRevert(bytes4(keccak256(bytes(string.concat(s.error, "()")))));
        vm.prank(taker_);
        markets.fillQuote(q, signature);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        if (!refused) {
            _merge(logs, taker_, s.takerMerge);
            _merge(logs, maker_, s.makerMerge);
            if (q.action == 1) _sale(logs, s.refundOnlyLeft);
        }
        eq(markets.getMarket(id).escrowMicros, s.escrow);
        eq(markets.feePool(id), s.feePool);
        eq(markets.getMarket(id).totalMintedPairs, s.openPairs);
        _account(s.taker, s.takerAfter);
        _account(s.maker, s.makerAfter);
    }

    function _merge(Vm.Log[] memory logs, address who, uint256[] memory row) private pure {
        uint256[4] memory got;
        uint256 found;
        for (uint256 j; j < logs.length; ++j) {
            if (logs[j].topics[0] != MERGED || logs[j].topics[2] != bytes32(uint256(uint160(who)))) continue;
            got = abi.decode(logs[j].data, (uint256[4]));
            ++found;
        }
        eq(found, row[0] == 0 ? 0 : 1);
        for (uint256 k; k < 4; ++k) eq(got[k], row[k]);
    }

    function _sale(Vm.Log[] memory logs, uint256 refundOnlyLeft) private pure {
        for (uint256 j; j < logs.length; ++j) {
            if (logs[j].topics[0] != SOLD) continue;
            (,,,,,, uint256 left,) =
                abi.decode(logs[j].data, (address, uint8, uint64, uint16, uint256, uint256, uint256, uint256));
            eq(left, refundOnlyLeft);
            return;
        }
        require(false, "no PositionSold event");
    }

    // A row: yes, no, cost, refundOnly, deferred, makerFree, wallet.
    function _account(uint256 account, int256[] memory row) private {
        address who = vm.addr(_key(account));
        (uint256 yes, uint256 no) = markets.getPosition(id, who);
        (uint256 refundOnly, uint256 deferred) = markets.positionClaims(id, who);
        eq(yes, uint256(row[0]));
        eq(no, uint256(row[1]));
        eq(markets.positionCost(id, who) - refundOnly, uint256(row[2]));
        eq(refundOnly, uint256(row[3]));
        eq(deferred, uint256(row[4]));
        eq(markets.makerFree(who), uint256(row[5]));
        require(int256(shares.balanceOf(who)) - int256(walletAtStart[account]) == row[6], "wallet mismatch");
    }

    function _settle(Outcome outcome, uint256[] memory payouts) private {
        vm.prank(address(resolution)); markets.finalize(id, outcome, address(this));
        for (uint256 i; i < ACCOUNTS; ++i) {
            address who = vm.addr(_key(i));
            uint256 before = shares.balanceOf(who);
            if (markets.hasInterest(id, who)) { vm.prank(who); markets.redeem(id); }
            eq(shares.balanceOf(who) - before, payouts[i]);
        }
        eq(markets.getMarket(id).escrowMicros, 0);
    }
}
