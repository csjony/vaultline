// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice The cheatcodes these tests use, at the standard address Foundry and Hardhat's EDR
///         both implement, with a few assertions. Kept here instead of depending on forge-std.
interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function expectRevert(bytes calldata) external;
    function expectRevert(bytes4) external;
    function expectRevert() external;
    function expectEmit(bool, bool, bool, bool) external;
    function assume(bool) external;
    function label(address, string calldata) external;
    function addr(uint256) external returns (address);
}

abstract contract Test {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    struct FuzzSelector { address addr; bytes4[] selectors; }

    function bound(uint256 x, uint256 lo, uint256 hi) internal pure returns (uint256) {
        require(lo <= hi, "bound: lo > hi");
        if (x >= lo && x <= hi) return x;
        return lo + (x % (hi - lo + 1));
    }

    function assertEq(uint256 a, uint256 b, string memory why) internal pure {
        if (a != b) revert(string.concat(why, ": ", _s(a), " != ", _s(b)));
    }
    function assertEq(address a, address b, string memory why) internal pure { require(a == b, why); }
    function assertEq(bool a, bool b, string memory why) internal pure { require(a == b, why); }
    function assertTrue(bool c, string memory why) internal pure { require(c, why); }
    function assertGt(uint256 a, uint256 b, string memory why) internal pure {
        if (a <= b) revert(string.concat(why, ": ", _s(a), " <= ", _s(b)));
    }
    function assertGe(uint256 a, uint256 b, string memory why) internal pure {
        if (a < b) revert(string.concat(why, ": ", _s(a), " < ", _s(b)));
    }
    function assertLe(uint256 a, uint256 b, string memory why) internal pure {
        if (a > b) revert(string.concat(why, ": ", _s(a), " > ", _s(b)));
    }
    function assertLt(uint256 a, uint256 b, string memory why) internal pure {
        if (a >= b) revert(string.concat(why, ": ", _s(a), " >= ", _s(b)));
    }
    function assertApproxEqAbs(uint256 a, uint256 b, uint256 tol, string memory why) internal pure {
        uint256 d = a > b ? a - b : b - a;
        if (d > tol) revert(string.concat(why, ": ", _s(a), " vs ", _s(b)));
    }
    function assertApproxEqRel(uint256 a, uint256 b, uint256 tolWad, string memory why) internal pure {
        uint256 d = a > b ? a - b : b - a;
        if (b == 0 ? a != 0 : d * 1e18 / b > tolWad) revert(string.concat(why, ": ", _s(a), " vs ", _s(b)));
    }

    function _s(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        bytes memory b;
        while (v > 0) { b = abi.encodePacked(bytes1(uint8(48 + v % 10)), b); v /= 10; }
        return string(b);
    }
}
