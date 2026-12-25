// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../utils/Test.sol";
import {LendingPool} from "../../contracts/LendingPool.sol";
import {OracleRouter} from "../../contracts/oracle/OracleRouter.sol";
import {IAggregatorV3} from "../../contracts/interfaces/IAggregatorV3.sol";
import {MockAggregator} from "../../contracts/mocks/MockAggregator.sol";
import {MockERC20} from "../../contracts/mocks/MockERC20.sol";

/// @notice A pool lending a 6-decimal dollar token against an 18-decimal ether token at $3,000.
abstract contract Base is Test {
    MockERC20 usd;
    MockERC20 weth;
    MockAggregator usdFeed;
    MockAggregator ethFeed;
    OracleRouter oracle;
    LendingPool pool;

    address lena = address(0x1E4A); // lender
    address bob = address(0xB0B); // borrower
    address liz = address(0x112); // liquidator

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        usd = new MockERC20("Test Dollar", "tUSD", 6);
        weth = new MockERC20("Test Ether", "tETH", 18);
        usdFeed = new MockAggregator(8, "USD / USD");
        ethFeed = new MockAggregator(8, "ETH / USD");
        usdFeed.setPrice(1e8);
        ethFeed.setPrice(3_000e8);
        oracle = new OracleRouter(address(this));
        oracle.setFeed(address(usd), usdFeed, IAggregatorV3(address(0)), 1 days, 0);
        oracle.setFeed(address(weth), ethFeed, IAggregatorV3(address(0)), 1 hours, 0);
        pool = new LendingPool(
            usd, weth, oracle,
            LendingPool.RiskParams({maxLtvBps: 7_500, liquidationThresholdBps: 8_000, liquidationBonusBps: 500, closeFactorBps: 5_000}),
            LendingPool.RateModel({baseRate: 0, slope1: 0.04e18, slope2: 0.75e18, kink: 0.8e18}),
            address(this)
        );
        for (uint256 i; i < 3; i++) {
            address a = [lena, bob, liz][i];
            vm.startPrank(a);
            usd.approve(address(pool), type(uint256).max);
            weth.approve(address(pool), type(uint256).max);
            vm.stopPrank();
        }
    }

    function lend(address who, uint256 amount) internal returns (uint256 shares) {
        usd.mint(who, amount);
        vm.prank(who);
        shares = pool.deposit(amount, who);
    }

    function post(address who, uint256 amount) internal {
        weth.mint(who, amount);
        vm.prank(who);
        pool.depositCollateral(amount);
    }

    function setEth(int256 dollars) internal {
        ethFeed.setPrice(dollars * 1e8);
        usdFeed.setPrice(1e8);
    }
}
