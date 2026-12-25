// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "../utils/Test.sol";
import {OracleRouter} from "../../contracts/oracle/OracleRouter.sol";
import {IAggregatorV3} from "../../contracts/interfaces/IAggregatorV3.sol";
import {MockAggregator} from "../../contracts/mocks/MockAggregator.sol";

contract OracleRouterTest is Test {
    OracleRouter router;
    MockAggregator primary;
    MockAggregator secondary;
    address constant WETH = address(0xE7);

    function setUp() public {
        vm.warp(1_800_000_000);
        router = new OracleRouter(address(this));
        primary = new MockAggregator(8, "ETH / USD");
        secondary = new MockAggregator(18, "ETH / USD backup");
        primary.setPrice(3_000e8);
        secondary.setPrice(3_010e18);
        router.setFeed(WETH, primary, secondary, 1 hours, 200);
    }

    function test_normalisesTo18Decimals() public view {
        (uint256 p, OracleRouter.Source s) = router.price(WETH);
        assertEq(p, 3_000e18, "price");
        assertTrue(s == OracleRouter.Source.Primary, "source");
        assertEq(router.value(WETH, 2e18, 18), 6_000e18, "value of 2 tokens");
    }

    function test_stalePrimaryFallsBackToSecondary() public {
        vm.warp(block.timestamp + 2 hours);
        secondary.setPrice(2_990e18);
        (uint256 p, OracleRouter.Source s) = router.price(WETH);
        assertEq(p, 2_990e18, "secondary price");
        assertTrue(s == OracleRouter.Source.Secondary, "source");
    }

    function test_revertsWhenBothStale() public {
        vm.warp(block.timestamp + 1 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(OracleRouter.NoValidPrice.selector, WETH));
        router.price(WETH);
    }

    function test_rejectsBadAnswers() public {
        // A negative or zero answer, a round answered in an earlier round, a time in the future
        // and a feed that reverts each count as no price, so the backup is used.
        primary.setRound(5, -1, block.timestamp, block.timestamp, 5);
        assertTrue(_source() == OracleRouter.Source.Secondary, "negative");
        primary.setRound(5, 0, block.timestamp, block.timestamp, 5);
        assertTrue(_source() == OracleRouter.Source.Secondary, "zero");
        primary.setRound(6, 3_000e8, block.timestamp, block.timestamp, 5);
        assertTrue(_source() == OracleRouter.Source.Secondary, "carried over round");
        primary.setRound(7, 3_000e8, block.timestamp, block.timestamp + 60, 7);
        assertTrue(_source() == OracleRouter.Source.Secondary, "future timestamp");
        primary.setPrice(3_000e8);
        primary.setBroken(true);
        assertTrue(_source() == OracleRouter.Source.Secondary, "reverting feed");
    }

    function test_feedsThatDisagreeStopEverything() public {
        secondary.setPrice(3_100e18); // 3.3% apart, tolerance 2%
        vm.expectRevert(abi.encodeWithSelector(OracleRouter.FeedsDisagree.selector, WETH, 3_000e18, 3_100e18));
        router.price(WETH);
    }

    function testFuzz_deviationBoundary(uint256 bps) public {
        bps = bound(bps, 0, 400);
        secondary.setPrice(int256(3_000e18 + 3_000e18 * bps / 10_000));
        if (bps <= 200) {
            (uint256 p,) = router.price(WETH);
            assertEq(p, 3_000e18, "within tolerance uses the primary");
        } else {
            vm.expectRevert();
            router.price(WETH);
        }
    }

    function test_sequencerDownAndGracePeriod() public {
        MockAggregator seq = new MockAggregator(0, "L2 sequencer uptime");
        router.setSequencerUptimeFeed(seq);
        seq.setRound(1, 1, block.timestamp, block.timestamp, 1);
        vm.expectRevert(OracleRouter.SequencerDown.selector);
        router.price(WETH);

        seq.setRound(2, 0, block.timestamp, block.timestamp, 2); // back up just now
        vm.expectRevert(abi.encodeWithSelector(OracleRouter.SequencerGracePeriod.selector, 3600));
        router.price(WETH);

        vm.warp(block.timestamp + 1 hours + 1);
        primary.setPrice(3_000e8);
        secondary.setPrice(3_000e18);
        (uint256 p,) = router.price(WETH);
        assertEq(p, 3_000e18, "price after the grace period");
    }

    function test_onlyOwnerConfigures_andValidates() public {
        vm.prank(address(0xBAD));
        vm.expectRevert();
        router.setFeed(WETH, primary, secondary, 1 hours, 200);

        vm.expectRevert(OracleRouter.BadFeedConfig.selector);
        router.setFeed(WETH, IAggregatorV3(address(0)), secondary, 1 hours, 200);
        vm.expectRevert(OracleRouter.BadFeedConfig.selector);
        router.setFeed(WETH, primary, secondary, 0, 200);
        vm.expectRevert(OracleRouter.BadFeedConfig.selector);
        router.setFeed(WETH, primary, secondary, 1 hours, 5_000);

        vm.expectRevert(abi.encodeWithSelector(OracleRouter.NoFeed.selector, address(0xABC)));
        router.price(address(0xABC));
    }

    function _source() internal view returns (OracleRouter.Source s) {
        (, s) = router.price(WETH);
    }
}
