// Deploys a market the way it should run: the contracts belong to a timelock, so lenders and
// borrowers see every change coming and can leave first; a guardian can pause new risk at
// once, and do nothing else.
//
//   npx hardhat ignition deploy ignition/modules/Vaultline.ts --network <name> \
//     --parameters ignition/parameters/example.json --verify
//
// Ownership moves in two steps, so a mistyped address can't swallow it. The last one is the
// multisig's: schedule and execute acceptOwnership() on both contracts through the timelock.
import { buildModule } from "@nomicfoundation/hardhat-ignition/modules";
import { parseUnits } from "viem";

export default buildModule("Vaultline", (m) => {
  const deployer = m.getAccount(0);
  const multisig = m.getParameter("multisig");
  const loanAsset = m.getParameter("loanAsset");
  const collateralAsset = m.getParameter("collateralAsset");

  const timelock = m.contract("TimelockController", [
    m.getParameter("delaySeconds", 2n * 86_400n), // how long a change is public before it can happen
    [multisig], // proposes, and can cancel
    [multisig], // executes
    "0x0000000000000000000000000000000000000000", // no admin besides the timelock itself
  ]);

  const oracle = m.contract("OracleRouter", [deployer]);
  const loanFeed = m.call(oracle, "setFeed", [
    loanAsset, m.getParameter("loanFeed"), m.getParameter("loanBackupFeed"),
    m.getParameter("loanHeartbeat", 86_400), m.getParameter("maxDeviationBps", 200),
  ], { id: "setLoanFeed" });
  const collateralFeed = m.call(oracle, "setFeed", [
    collateralAsset, m.getParameter("collateralFeed"), m.getParameter("collateralBackupFeed"),
    m.getParameter("collateralHeartbeat", 3_600), m.getParameter("maxDeviationBps", 200),
  ], { id: "setCollateralFeed" });
  // The L2's sequencer uptime feed; the zero address on a chain without one.
  const sequencer = m.call(oracle, "setSequencerUptimeFeed", [m.getParameter("sequencerFeed")]);

  const pool = m.contract("LendingPool", [
    loanAsset, collateralAsset, oracle,
    { maxLtvBps: 7_500, liquidationThresholdBps: 8_000, liquidationBonusBps: 500, closeFactorBps: 5_000 },
    { baseRate: parseUnits("0.005", 18), slope1: parseUnits("0.04", 18), slope2: parseUnits("0.75", 18), kink: parseUnits("0.8", 18) },
    deployer,
  ]);
  const guardian = m.call(pool, "setGuardian", [m.getParameter("guardian")]);

  m.call(oracle, "transferOwnership", [timelock], { id: "oracleToTimelock", after: [loanFeed, collateralFeed, sequencer] });
  m.call(pool, "transferOwnership", [timelock], { id: "poolToTimelock", after: [guardian] });

  return { timelock, oracle, pool };
});
