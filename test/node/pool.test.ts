// An end-to-end run through viem, the way a front end or a keeper bot talks to the contracts:
// deploy, lend, borrow, let the price fall and liquidate, reading the events back.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEventLogs, parseUnits, zeroAddress } from "viem";

describe("LendingPool through viem", async () => {
  const { viem, networkHelpers } = await network.create();
  const [owner, lender, borrower, keeper] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  const usd = await viem.deployContract("MockERC20", ["Test Dollar", "tUSD", 6]);
  const weth = await viem.deployContract("MockERC20", ["Test Ether", "tETH", 18]);
  const usdFeed = await viem.deployContract("MockAggregator", [8, "USD / USD"]);
  const ethFeed = await viem.deployContract("MockAggregator", [8, "ETH / USD"]);
  await usdFeed.write.setPrice([10n ** 8n]);
  await ethFeed.write.setPrice([3_000n * 10n ** 8n]);
  const oracle = await viem.deployContract("OracleRouter", [owner.account.address]);
  await oracle.write.setFeed([usd.address, usdFeed.address, zeroAddress, 86_400, 0]);
  await oracle.write.setFeed([weth.address, ethFeed.address, zeroAddress, 3_600, 0]);
  const pool = await viem.deployContract("LendingPool", [
    usd.address, weth.address, oracle.address,
    { maxLtvBps: 7_500, liquidationThresholdBps: 8_000, liquidationBonusBps: 500, closeFactorBps: 5_000 },
    { baseRate: 0n, slope1: parseUnits("0.04", 18), slope2: parseUnits("0.75", 18), kink: parseUnits("0.8", 18) },
    owner.account.address,
  ]);

  it("lends, borrows, accrues and liquidates", async () => {
    const as = (w: typeof lender) => ({ account: w.account });
    await usd.write.mint([lender.account.address, parseUnits("100000", 6)]);
    await usd.write.approve([pool.address, 2n ** 256n - 1n], as(lender));
    await pool.write.deposit([parseUnits("100000", 6), lender.account.address], as(lender));

    await weth.write.mint([borrower.account.address, parseUnits("10", 18)]);
    await weth.write.approve([pool.address, 2n ** 256n - 1n], as(borrower));
    await pool.write.depositCollateral([parseUnits("10", 18)], as(borrower));
    const tx = await pool.write.borrow([parseUnits("22000", 6)], as(borrower));
    const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
    const [borrowed] = parseEventLogs({ abi: pool.abi, logs: receipt.logs, eventName: "Borrowed" });
    assert.equal(borrowed!.args.amount, parseUnits("22000", 6));

    await networkHelpers.time.increase(30 * 86_400);
    await usdFeed.write.setPrice([10n ** 8n]);
    await ethFeed.write.setPrice([2_600n * 10n ** 8n]);
    const debt = await pool.read.debtOf([borrower.account.address]);
    assert.ok(debt > parseUnits("22000", 6), "interest accrued");
    assert.ok((await pool.read.healthFactor([borrower.account.address])) < 10n ** 18n, "now liquidatable");

    await usd.write.mint([keeper.account.address, parseUnits("50000", 6)]);
    await usd.write.approve([pool.address, 2n ** 256n - 1n], as(keeper));
    const ltx = await pool.write.liquidate([borrower.account.address, parseUnits("50000", 6)], as(keeper));
    const lrec = await publicClient.waitForTransactionReceipt({ hash: ltx });
    const [liq] = parseEventLogs({ abi: pool.abi, logs: lrec.logs, eventName: "Liquidated" });
    assert.equal(liq!.args.user.toLowerCase(), borrower.account.address.toLowerCase());
    assert.ok(liq!.args.seized > 0n);
    assert.ok((await pool.read.healthFactor([borrower.account.address])) > 10n ** 18n, "healthy again");
  });
});
