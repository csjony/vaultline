// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {Test} from "../utils/Test.sol";
import {LendingPool} from "../../contracts/LendingPool.sol";
import {MockAggregator} from "../../contracts/mocks/MockAggregator.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/// @notice Random sequences of lending, borrowing, repaying, liquidating, price moves and time.
contract Handler is Test {
    LendingPool pool;
    MockERC20 usd;
    MockERC20 weth;
    MockAggregator ethFeed;
    MockAggregator usdFeed;
    address[4] actors = [address(0xA1), address(0xA2), address(0xA3), address(0xA4)];
    uint256 public ghostLent;
    uint256 public ghostWithdrawn;
    uint256 public ghostLiquidations;

    constructor(LendingPool p, MockERC20 u, MockERC20 w, MockAggregator ef, MockAggregator uf) {
        (pool, usd, weth, ethFeed, usdFeed) = (p, u, w, ef, uf);
        for (uint256 i; i < 4; i++) {
            vm.startPrank(actors[i]);
            usd.approve(address(pool), type(uint256).max);
            weth.approve(address(pool), type(uint256).max);
            vm.stopPrank();
        }
    }

    function actorsList() external view returns (address[4] memory) { return actors; }

    function lend(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        amount = bound(amount, 1e6, 1_000_000e6);
        usd.mint(a, amount);
        vm.prank(a);
        pool.deposit(amount, a);
        ghostLent += amount;
    }

    function withdraw(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        uint256 max = pool.maxWithdraw(a);
        if (max == 0) return;
        amount = bound(amount, 1, max);
        vm.prank(a);
        pool.withdraw(amount, a, a);
        ghostWithdrawn += amount;
    }

    function postCollateral(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        amount = bound(amount, 0.01e18, 500e18);
        weth.mint(a, amount);
        vm.prank(a);
        pool.depositCollateral(amount);
    }

    function borrow(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        uint256 max = pool.borrowable(a);
        if (max == 0) return;
        amount = bound(amount, 1, max);
        vm.prank(a);
        pool.borrow(amount);
    }

    function repay(uint256 who, uint256 amount) external {
        address a = actors[who % 4];
        uint256 debt = pool.debtOf(a);
        if (debt == 0) return;
        amount = bound(amount, 1, debt);
        usd.mint(a, amount);
        vm.prank(a);
        pool.repay(a, amount);
    }

    function liquidate(uint256 who, uint256 by, uint256 amount) external {
        address a = actors[who % 4];
        address l = actors[by % 4];
        if (a == l || pool.debtOf(a) == 0 || pool.healthFactor(a) >= 1e18) return;
        amount = bound(amount, 1, pool.debtOf(a));
        usd.mint(l, amount);
        vm.prank(l);
        pool.liquidate(a, amount);
        ghostLiquidations++;
    }

    /// Borrow to the limit, let the price fall by 10 to 70%, and liquidate: the path that
    /// random calls rarely line up on their own.
    function borrowThenCrash(uint256 who, uint256 by, uint256 drop, uint256 amount) external {
        address a = actors[who % 4];
        address l = actors[(who + 1 + by % 3) % 4];
        if (pool.collateralOf(a) == 0) return;
        uint256 max = pool.borrowable(a);
        if (max > 0) {
            vm.prank(a);
            pool.borrow(max);
        }
        if (pool.debtOf(a) == 0) return;
        int256 p = ethFeed.answer();
        ethFeed.setPrice(p - p * int256(bound(drop, 10, 70)) / 100);
        usdFeed.setPrice(1e8);
        if (pool.healthFactor(a) >= 1e18) return;
        amount = bound(amount, 1, pool.debtOf(a));
        usd.mint(l, amount);
        vm.prank(l);
        pool.liquidate(a, amount);
        ghostLiquidations++;
    }

    function movePrice(uint256 dollars) external {
        ethFeed.setPrice(int256(bound(dollars, 500, 6_000)) * 1e8);
        usdFeed.setPrice(1e8);
    }

    function passTime(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 50 minutes));
        ethFeed.setPrice(ethFeed.answer());
        usdFeed.setPrice(1e8);
    }
}

contract InvariantsTest is Base {
    Handler handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(pool, usd, weth, ethFeed, usdFeed);
    }

    function targetContracts() public view returns (address[] memory t) {
        t = new address[](1);
        t[0] = address(handler);
    }

    /// Each position's debt rounds up, so together they always cover what the pool counts as owed.
    function invariant_positionsCoverPoolDebt() public view {
        address[4] memory a = handler.actorsList();
        uint256 sum;
        for (uint256 i; i < 4; i++) sum += pool.debtOf(a[i]);
        assertGe(sum, pool.totalDebt(), "positions cover pool debt");
    }

    /// Lenders' shares never claim more than the pool has (rounding favours the pool).
    function invariant_sharesAreBacked() public view {
        assertLe(pool.convertToAssets(pool.totalSupply()), pool.totalAssets(), "shares backed");
    }

    /// Scaled debts of every position add up to the pool's total exactly.
    function invariant_positionsAddUp() public view {
        address[4] memory a = handler.actorsList();
        uint256 sum;
        for (uint256 i; i < 4; i++) sum += pool.scaledDebtOf(a[i]);
        assertEq(sum, pool.totalScaledDebt(), "scaled debts add up");
    }

    /// Collateral held equals collateral recorded.
    function invariant_collateralAccounted() public view {
        address[4] memory a = handler.actorsList();
        uint256 sum;
        for (uint256 i; i < 4; i++) sum += pool.collateralOf(a[i]);
        assertEq(sum, weth.balanceOf(address(pool)), "collateral accounted");
    }

    /// Without bad debt, lenders lose nothing: their shares are worth at least what they put in less what they took.
    function invariant_lendersWholeWithoutBadDebt() public view {
        if (pool.totalBadDebt() > 0) return;
        assertGe(pool.totalAssets() + 10, handler.ghostLent() - handler.ghostWithdrawn(), "lenders whole");
    }
}
