// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Base} from "./Base.sol";
import {LendingPool} from "../../contracts/LendingPool.sol";
import {OracleRouter} from "../../contracts/oracle/OracleRouter.sol";

contract LendingPoolTest is Base {
    function test_lendBorrowRepayWithdraw() public {
        lend(lena, 100_000e6);
        post(bob, 10e18); // $30,000
        vm.prank(bob);
        pool.borrow(20_000e6);
        assertEq(usd.balanceOf(bob), 20_000e6, "bob has the loan");
        assertEq(pool.debtOf(bob), 20_000e6, "debt");
        assertEq(pool.healthFactor(bob), 1.2e18, "health: 30,000 * 0.8 / 20,000");

        usd.mint(bob, 1_000e6);
        vm.prank(bob);
        pool.repay(bob, type(uint256).max);
        assertEq(pool.debtOf(bob), 0, "repaid in full");
        vm.prank(bob);
        pool.withdrawCollateral(10e18);
        assertEq(weth.balanceOf(bob), 10e18, "collateral back");
    }

    function test_cannotBorrowPastTheLimit() public {
        lend(lena, 100_000e6);
        post(bob, 10e18);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(LendingPool.ExceedsBorrowLimit.selector, 22_501e18, 22_500e18));
        pool.borrow(22_501e6);
        assertEq(pool.borrowable(bob), 22_500e6, "borrowable");
        vm.prank(bob);
        pool.borrow(22_500e6);
    }

    function test_cannotWithdrawCollateralThatBacksALoan() public {
        lend(lena, 100_000e6);
        post(bob, 10e18);
        vm.startPrank(bob);
        pool.borrow(15_000e6);
        vm.expectRevert();
        pool.withdrawCollateral(4e18); // would leave $18,000 against $15,000 at 75%
        pool.withdrawCollateral(3e18); // leaves $21,000, limit $15,750
        vm.stopPrank();
    }

    function test_interestAccruesToLenders() public {
        lend(lena, 100_000e6);
        post(bob, 40e18);
        vm.prank(bob);
        pool.borrow(80_000e6); // 80% utilisation: 4% a year
        assertEq(pool.borrowRate(), 0.04e18, "rate at the kink");
        vm.warp(block.timestamp + 365 days);
        assertApproxEqAbs(pool.debtOf(bob), 83_200e6, 1, "a year at 4%");
        assertApproxEqAbs(pool.totalAssets(), 103_200e6, 1, "lenders earned it");
        assertApproxEqAbs(pool.convertToAssets(pool.balanceOf(lena)), 103_200e6, 2, "lena's shares are worth more");
    }

    function test_rateRisesSteeplyPastTheKink() public {
        lend(lena, 100_000e6);
        post(bob, 60e18);
        vm.prank(bob);
        pool.borrow(90_000e6); // 90%
        // 4% + 75% * (0.9 - 0.8) / 0.2 = 41.5%
        assertEq(pool.borrowRate(), 0.415e18, "rate past the kink");
        assertEq(pool.supplyRate(), 0.3735e18, "supply rate = borrow rate * utilisation");
    }

    function test_lendersCanOnlyWithdrawCash() public {
        lend(lena, 10_000e6);
        post(bob, 10e18);
        vm.prank(bob);
        pool.borrow(7_000e6);
        assertEq(pool.maxWithdraw(lena), 3_000e6, "only what isn't lent");
        vm.prank(lena);
        vm.expectRevert();
        pool.withdraw(3_001e6, lena, lena);
    }

    function test_liquidationAfterAPriceDrop() public {
        lend(lena, 100_000e6);
        post(bob, 10e18);
        vm.prank(bob);
        pool.borrow(22_000e6);

        vm.prank(liz);
        vm.expectRevert(abi.encodeWithSelector(LendingPool.PositionHealthy.selector, 1090909090909090909));
        pool.liquidate(bob, 1);

        setEth(2_600); // collateral $26,000 * 0.8 = $20,800 < $22,000
        assertLt(pool.healthFactor(bob), 1e18, "unhealthy");
        usd.mint(liz, 50_000e6);
        vm.prank(liz);
        (uint256 repaid, uint256 seized) = pool.liquidate(bob, 50_000e6);
        assertEq(repaid, 11_000e6, "close factor: half the debt");
        // $11,000 * 1.05 / $2,600 = 4.4423 ETH
        assertApproxEqAbs(seized, 4.442307692307692307e18, 1, "seized with a 5% bonus");
        assertEq(weth.balanceOf(liz), seized, "liquidator got the collateral");
        assertGt(pool.healthFactor(bob), 1e18, "healthier afterwards");
    }

    function test_badDebtIsWrittenOffAgainstLenders() public {
        lend(lena, 100_000e6);
        post(bob, 10e18);
        vm.prank(bob);
        pool.borrow(22_000e6);
        setEth(1_000); // collateral now $10,000 against $22,000 of debt
        usd.mint(liz, 50_000e6);
        vm.startPrank(liz);
        pool.liquidate(bob, 50_000e6);
        vm.stopPrank();
        assertEq(pool.collateralOf(bob), 0, "all collateral taken");
        assertEq(pool.debtOf(bob), 0, "the rest written off");
        assertGt(pool.totalBadDebt(), 0, "recorded");
        assertLt(pool.totalAssets(), 100_000e6, "lenders absorbed the loss");
    }

    function test_noPriceMeansNoBorrowingButRepayingStillWorks() public {
        lend(lena, 100_000e6);
        post(bob, 10e18);
        vm.prank(bob);
        pool.borrow(10_000e6);
        vm.warp(block.timestamp + 2 hours); // ETH feed's heartbeat is an hour
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(OracleRouter.NoValidPrice.selector, address(weth)));
        pool.borrow(1e6);
        vm.prank(liz);
        vm.expectRevert(abi.encodeWithSelector(OracleRouter.NoValidPrice.selector, address(weth)));
        pool.liquidate(bob, 1e6);
        vm.prank(bob);
        pool.repay(bob, 5_000e6);
        assertGt(pool.debtOf(bob), 5_000e6, "repaid half, plus two hours of interest left");
    }

    function test_pauseStopsNewRiskButNeverTrapsMoney() public {
        lend(lena, 100_000e6);
        post(bob, 10e18);
        vm.prank(bob);
        pool.borrow(10_000e6);
        pool.pause();
        assertEq(pool.maxDeposit(lena), 0, "no deposits while paused");
        vm.prank(bob);
        vm.expectRevert();
        pool.borrow(1e6);
        vm.startPrank(bob);
        pool.repay(bob, type(uint256).max);
        pool.withdrawCollateral(10e18);
        vm.stopPrank();
        vm.prank(lena);
        pool.withdraw(50_000e6, lena, lena);
        vm.prank(bob);
        vm.expectRevert();
        pool.pause();
    }

    function test_firstDepositorInflationAttackDoesNotPay() public {
        // The attacker deposits 1 unit, then donates a large sum to inflate the share price.
        address eve = address(0xE5E);
        usd.mint(eve, 10_000e6 + 1);
        vm.startPrank(eve);
        usd.approve(address(pool), type(uint256).max);
        pool.deposit(1, eve);
        usd.transfer(address(pool), 10_000e6);
        vm.stopPrank();
        // The victim still gets shares worth almost all of their deposit.
        lend(lena, 10_000e6);
        assertGt(pool.convertToAssets(pool.balanceOf(lena)), 9_999e6, "victim keeps their deposit");
        assertLt(pool.convertToAssets(pool.balanceOf(eve)), 10_001e6, "attacker gains nothing");
    }

    function test_loanAndCollateralMustDiffer() public {
        LendingPool.RiskParams memory r = LendingPool.RiskParams(7_500, 8_000, 500, 5_000);
        LendingPool.RateModel memory m = LendingPool.RateModel(0, 0.04e18, 0.75e18, 0.8e18);
        vm.expectRevert(LendingPool.BadParams.selector);
        new LendingPool(usd, usd, oracle, r, m, address(this));
    }

    function test_guardianCanOnlyPause() public {
        pool.setGuardian(liz);
        vm.prank(bob);
        vm.expectRevert(LendingPool.NotGuardian.selector);
        pool.pause();
        vm.startPrank(liz);
        pool.pause();
        vm.expectRevert();
        pool.unpause();
        vm.expectRevert();
        pool.setGuardian(bob);
        vm.stopPrank();
        pool.unpause();
    }

    function test_riskParamsAreValidated() public {
        vm.expectRevert(LendingPool.BadParams.selector);
        pool.setRiskParams(LendingPool.RiskParams({maxLtvBps: 8_000, liquidationThresholdBps: 8_000, liquidationBonusBps: 500, closeFactorBps: 5_000}));
        // A threshold of 96% with a 5% bonus would let liquidators take more than the debt is worth.
        vm.expectRevert(LendingPool.BadParams.selector);
        pool.setRiskParams(LendingPool.RiskParams({maxLtvBps: 9_000, liquidationThresholdBps: 9_600, liquidationBonusBps: 500, closeFactorBps: 5_000}));
    }

    function testFuzz_borrowNeverExceedsTheLimit(uint256 collateral, uint256 amount, uint256 price) public {
        collateral = bound(collateral, 0.01e18, 1_000e18);
        price = bound(price, 100, 20_000);
        setEth(int256(price));
        lend(lena, 100_000_000e6);
        post(bob, collateral);
        amount = bound(amount, 1, 50_000_000e6);
        uint256 limit = collateral * price * 75 / 100 / 1e12; // in 6-decimal dollars
        vm.prank(bob);
        if (amount > limit) {
            vm.expectRevert();
            pool.borrow(amount);
        } else {
            pool.borrow(amount);
            assertGe(pool.healthFactor(bob), 1e18, "a fresh loan is always healthy");
        }
    }

    function testFuzz_repayNeverLeavesMoreDebtThanBefore(uint256 borrowAmt, uint256 repayAmt, uint256 dt) public {
        lend(lena, 1_000_000e6);
        post(bob, 100e18);
        borrowAmt = bound(borrowAmt, 1e6, 200_000e6);
        vm.prank(bob);
        pool.borrow(borrowAmt);
        vm.warp(block.timestamp + bound(dt, 0, 30 minutes));
        uint256 before = pool.debtOf(bob);
        repayAmt = bound(repayAmt, 1, before);
        usd.mint(bob, repayAmt);
        vm.prank(bob);
        uint256 paid = pool.repay(bob, repayAmt);
        assertEq(paid, repayAmt, "paid what was asked");
        assertLe(pool.debtOf(bob), before - repayAmt + 1, "debt fell by the payment");
    }
}
