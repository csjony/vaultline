// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {IAggregatorV3} from "../interfaces/IAggregatorV3.sol";

/// @notice A price feed for tests and the simulation; the owner sets every field.
contract MockAggregator is IAggregatorV3 {
    uint8 public immutable decimals;
    string public description;
    uint80 public roundId;
    int256 public answer;
    uint256 public startedAt;
    uint256 public updatedAt;
    uint80 public answeredInRound;
    bool public broken;

    constructor(uint8 decimals_, string memory description_) {
        decimals = decimals_;
        description = description_;
    }

    function setPrice(int256 answer_) external {
        roundId++;
        answer = answer_;
        startedAt = block.timestamp;
        updatedAt = block.timestamp;
        answeredInRound = roundId;
    }

    function setRound(uint80 roundId_, int256 answer_, uint256 startedAt_, uint256 updatedAt_, uint80 answeredInRound_) external {
        (roundId, answer, startedAt, updatedAt, answeredInRound) = (roundId_, answer_, startedAt_, updatedAt_, answeredInRound_);
    }

    function setBroken(bool broken_) external { broken = broken_; }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!broken, "feed paused");
        return (roundId, answer, startedAt, updatedAt, answeredInRound);
    }
}
