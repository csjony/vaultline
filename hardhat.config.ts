import hardhatToolboxViem from "@nomicfoundation/hardhat-toolbox-viem";
import { defineConfig } from "hardhat/config";

// SOLC_PATH points at a local compiler (for example the solc npm package's soljson.js) when
// the official download server can't be reached; otherwise Hardhat downloads 0.8.30.
const path = process.env.SOLC_PATH;

export default defineConfig({
  plugins: [hardhatToolboxViem],
  solidity: {
    npmFilesToBuild: ["@openzeppelin/contracts/governance/TimelockController.sol"],
    profiles: {
      default: { version: "0.8.30", ...(path ? { path } : {}), settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" } },
    },
  },
  paths: { tests: { solidity: "./test/solidity", nodejs: "./test/node" } },
  test: { solidity: { fuzz: { runs: 512 }, invariant: { runs: 128, depth: 50, failOnRevert: false } } },
});
