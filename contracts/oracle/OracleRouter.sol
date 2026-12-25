// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";

/// @title OracleRouter
/// @notice Prices assets in USD with 18 decimals from Chainlink-style feeds, and refuses to
///         answer rather than answer wrongly. Each asset has a primary feed and an optional
///         secondary one. A price is used only if it is positive, not from the future, from a
///         completed round and fresher than the feed's heartbeat. When both feeds are fresh they
///         must agree within a tolerance; when only one is, that one is used. On an L2, the
///         sequencer uptime feed must report the sequencer up for at least the grace period,
///         so positions can't be liquidated on prices nobody could act on while it was down.
contract OracleRouter is Ownable2Step {
    struct Feed {
        IAggregatorV3 primary;
        IAggregatorV3 secondary; // address(0) when there is none
        uint32 heartbeat; // seconds a price stays valid
        uint16 maxDeviationBps; // how far the two feeds may disagree
    }

    enum Source { Primary, Secondary }

    uint256 public constant GRACE_PERIOD = 1 hours;
    uint16 public constant MAX_DEVIATION_LIMIT_BPS = 2_000;

    mapping(address asset => Feed) public feeds;
    IAggregatorV3 public sequencerUptimeFeed; // address(0) on L1

    event FeedSet(address indexed asset, address primary, address secondary, uint32 heartbeat, uint16 maxDeviationBps);
    event SequencerFeedSet(address feed);

    error NoFeed(address asset);
    error BadFeedConfig();
    error NoValidPrice(address asset);
    error FeedsDisagree(address asset, uint256 primaryPrice, uint256 secondaryPrice);
    error SequencerDown();
    error SequencerGracePeriod(uint256 secondsLeft);

    constructor(address owner_) Ownable(owner_) {}

    function setFeed(address asset, IAggregatorV3 primary, IAggregatorV3 secondary, uint32 heartbeat, uint16 maxDeviationBps)
        external
        onlyOwner
    {
        if (address(primary) == address(0) || heartbeat == 0 || heartbeat > 2 days) revert BadFeedConfig();
        if (address(secondary) != address(0) && (maxDeviationBps == 0 || maxDeviationBps > MAX_DEVIATION_LIMIT_BPS)) {
            revert BadFeedConfig();
        }
        if (primary.decimals() > 18 || (address(secondary) != address(0) && secondary.decimals() > 18)) revert BadFeedConfig();
        feeds[asset] = Feed(primary, secondary, heartbeat, maxDeviationBps);
        emit FeedSet(asset, address(primary), address(secondary), heartbeat, maxDeviationBps);
    }

    function setSequencerUptimeFeed(IAggregatorV3 feed) external onlyOwner {
        sequencerUptimeFeed = feed;
        emit SequencerFeedSet(address(feed));
    }

    /// @return price USD per whole token, 18 decimals
    /// @return source which feed it came from
    function price(address asset) public view returns (uint256, Source) {
        Feed memory f = feeds[asset];
        if (address(f.primary) == address(0)) revert NoFeed(asset);
        _checkSequencer();

        (bool okA, uint256 a) = _read(f.primary, f.heartbeat);
        (bool okB, uint256 b) = address(f.secondary) == address(0) ? (false, 0) : _read(f.secondary, f.heartbeat);

        if (okA && okB) {
            uint256 hi = a > b ? a : b;
            uint256 lo = a > b ? b : a;
            if ((hi - lo) * 10_000 > lo * f.maxDeviationBps) revert FeedsDisagree(asset, a, b);
            return (a, Source.Primary);
        }
        if (okA) return (a, Source.Primary);
        if (okB) return (b, Source.Secondary);
        revert NoValidPrice(asset);
    }

    /// @notice The value in USD (18 decimals) of `amount` of `asset`, which has `tokenDecimals` decimals.
    function value(address asset, uint256 amount, uint8 tokenDecimals) external view returns (uint256) {
        (uint256 p,) = price(asset);
        return amount * p / 10 ** tokenDecimals;
    }

    function _read(IAggregatorV3 feed, uint32 heartbeat) internal view returns (bool ok, uint256 normalised) {
        // A feed that reverts (paused, deprecated, access-controlled) counts as no price.
        try feed.latestRoundData() returns (uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80 answeredInRound) {
            if (answer <= 0 || updatedAt == 0 || updatedAt > block.timestamp) return (false, 0);
            if (block.timestamp - updatedAt > heartbeat) return (false, 0);
            if (answeredInRound < roundId) return (false, 0);
            return (true, uint256(answer) * 10 ** (18 - feed.decimals()));
        } catch {
            return (false, 0);
        }
    }

    function _checkSequencer() internal view {
        IAggregatorV3 s = sequencerUptimeFeed;
        if (address(s) == address(0)) return;
        (, int256 answer, uint256 startedAt,,) = s.latestRoundData();
        // Chainlink's uptime feeds answer 0 when the sequencer is up and 1 when it is down.
        if (answer != 0) revert SequencerDown();
        uint256 upFor = block.timestamp - startedAt;
        if (upFor <= GRACE_PERIOD) revert SequencerGracePeriod(GRACE_PERIOD - upFor);
    }
}
