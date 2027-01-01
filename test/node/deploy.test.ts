// Runs the deployment module that a real launch would use, and checks who can do what after it.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, zeroAddress, zeroHash } from "viem";
import Vaultline from "../../ignition/modules/Vaultline.js";

const DELAY = 2n * 86_400n;

describe("deployment", async () => {
  const { viem, ignition, networkHelpers } = await network.create();
  const [deployer, multisig, guardian, stranger] = await viem.getWalletClients();
  const as = (w: typeof deployer) => ({ account: w!.account });

  const usd = await viem.deployContract("MockERC20", ["Test Dollar", "tUSD", 6]);
  const weth = await viem.deployContract("MockERC20", ["Test Ether", "tETH", 18]);
  const feeds = [await viem.deployContract("MockAggregator", [8, "USD / USD"]), await viem.deployContract("MockAggregator", [8, "ETH / USD"])] as const;
  await feeds[0].write.setPrice([10n ** 8n]);
  await feeds[1].write.setPrice([3_000n * 10n ** 8n]);

  const { timelock, oracle, pool } = await ignition.deploy(Vaultline, {
    parameters: {
      Vaultline: {
        multisig: multisig!.account.address, guardian: guardian!.account.address, delaySeconds: DELAY,
        loanAsset: usd.address, loanFeed: feeds[0].address, loanBackupFeed: zeroAddress,
        collateralAsset: weth.address, collateralFeed: feeds[1].address, collateralBackupFeed: zeroAddress,
        sequencerFeed: zeroAddress,
      },
    },
  });

  // What the multisig does for every change: announce it, wait, carry it out.
  const viaTimelock = async (target: `0x${string}`, data: `0x${string}`) => {
    await timelock.write.schedule([target, 0n, data, zeroHash, zeroHash, DELAY], as(multisig));
    await assert.rejects(timelock.write.execute([target, 0n, data, zeroHash, zeroHash], as(multisig)), "not before the delay");
    await networkHelpers.time.increase(DELAY);
    await timelock.write.execute([target, 0n, data, zeroHash, zeroHash], as(multisig));
  };

  it("hands both contracts to the timelock", async () => {
    const accept = encodeFunctionData({ abi: pool.abi, functionName: "acceptOwnership" });
    await viaTimelock(pool.address, accept);
    await viaTimelock(oracle.address, accept);
    for (const c of [pool, oracle]) assert.equal((await c.read.owner()).toLowerCase(), timelock.address.toLowerCase());
    await assert.rejects(pool.write.setGuardian([deployer!.account.address], as(deployer)), "the deployer keeps nothing");
    await assert.rejects(oracle.write.setSequencerUptimeFeed([zeroAddress], as(deployer)), "the deployer keeps nothing");
    assert.equal(await timelock.read.hasRole([zeroHash, deployer!.account.address]), false, "nor the timelock");
  });

  it("lets the guardian pause at once, and nothing else", async () => {
    await assert.rejects(pool.write.pause(as(stranger)));
    await pool.write.pause(as(guardian));
    assert.equal(await pool.read.paused(), true);
    await assert.rejects(pool.write.unpause(as(guardian)), "opening again is the owner's decision");
    await assert.rejects(pool.write.setGuardian([stranger!.account.address], as(guardian)));
    await viaTimelock(pool.address, encodeFunctionData({ abi: pool.abi, functionName: "unpause" }));
    assert.equal(await pool.read.paused(), false);
  });
});
