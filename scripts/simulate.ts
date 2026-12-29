// A 120-day market, run as real transactions on Hardhat's in-process EVM, recorded for the
// demo page. Everything is made up: three lenders, four borrowers, a keeper bot and an ether
// price path with a stalled feed, a feed disagreement and a crash. Output: site/data.json.

import { writeFileSync } from "node:fs";
import { network } from "hardhat";
import { BaseError, ContractFunctionRevertedError, formatUnits, parseUnits, toFunctionSelector, zeroAddress, type Abi, type Hash } from "viem";

const { viem, networkHelpers } = await network.create();
const wallets = await viem.getWalletClients();
const [owner, ...rest] = wallets;
const lenders = rest.slice(0, 3);
const borrowers = rest.slice(3, 7);
const keeper = rest[7]!;
const pc = await viem.getPublicClient();
const NAMES = new Map<string, string>([
  [owner!.account.address, "Owner"], ...lenders.map((w, i) => [w.account.address, ["Lena", "Omar", "Priya"][i]!] as [string, string]),
  ...borrowers.map((w, i) => [w.account.address, ["Bo", "Cleo", "Dev", "Eli"][i]!] as [string, string]), [keeper.account.address, "Keeper bot"],
]);

const usd = await viem.deployContract("MockERC20", ["Test Dollar", "tUSD", 6]);
const weth = await viem.deployContract("MockERC20", ["Test Ether", "tETH", 18]);
const usdFeed = await viem.deployContract("MockAggregator", [8, "USD / USD"]);
const ethPrimary = await viem.deployContract("MockAggregator", [8, "ETH / USD (primary)"]);
const ethBackup = await viem.deployContract("MockAggregator", [18, "ETH / USD (backup)"]);
const oracle = await viem.deployContract("OracleRouter", [owner!.account.address]);
const pool = await viem.deployContract("LendingPool", [
  usd.address, weth.address, oracle.address,
  { maxLtvBps: 7_500, liquidationThresholdBps: 8_000, liquidationBonusBps: 500, closeFactorBps: 5_000 },
  { baseRate: parseUnits("0.005", 18), slope1: parseUnits("0.04", 18), slope2: parseUnits("0.75", 18), kink: parseUnits("0.8", 18) },
  owner!.account.address,
]);
await oracle.write.setFeed([usd.address, usdFeed.address, zeroAddress, 86_400, 0]);
await oracle.write.setFeed([weth.address, ethPrimary.address, ethBackup.address, 3_600, 200]);

const MAX = 2n ** 256n - 1n;
// Errors from any of the contracts, by selector, so a refusal from the oracle reads by name.
const errorNames = new Map<string, string>();
for (const abi of [pool.abi, oracle.abi]) {
  for (const item of abi as Abi) {
    if (item.type === "error") errorNames.set(toFunctionSelector(`${item.name}(${item.inputs.map((i) => i.type).join(",")})`), item.name);
  }
}
for (const w of [...lenders, ...borrowers, keeper]) {
  await usd.write.approve([pool.address, MAX], { account: w.account });
  await weth.write.approve([pool.address, MAX], { account: w.account });
}

type Ev = { day: number; kind: string; who?: string; text: string; tx?: Hash; gas?: string; reverted?: string };
const events: Ev[] = [];
const days: Record<string, unknown>[] = [];
const gas: Record<string, bigint[]> = {};
let day = 0;
let primaryLive = true;
let ethPrice = 3_000;

async function send(fn: string, who: (typeof wallets)[number], call: () => Promise<Hash>, text: string, kind = fn) {
  try {
    const tx = await call();
    const r = await pc.waitForTransactionReceipt({ hash: tx });
    (gas[fn] ??= []).push(r.gasUsed);
    events.push({ day, kind, who: NAMES.get(who.account.address), text, tx, gas: r.gasUsed.toString() });
    return r;
  } catch (e) {
    let reason = (e as Error).message.split("\n")[0]!;
    if (e instanceof BaseError) {
      const c = e.walk((x) => x instanceof ContractFunctionRevertedError);
      if (c instanceof ContractFunctionRevertedError) reason = c.data?.errorName ?? (c.signature && errorNames.get(c.signature)) ?? c.reason ?? reason;
    }
    events.push({ day, kind, who: NAMES.get(who.account.address), text, reverted: reason });
    return null;
  }
}
const usdAmt = (n: number) => parseUnits(String(n), 6);
const ethAmt = (n: number) => parseUnits(String(n), 18);

async function feeds() {
  await usdFeed.write.setPrice([10n ** 8n]);
  if (primaryLive) await ethPrimary.write.setPrice([BigInt(Math.round(ethPrice * 1e8))]);
  await ethBackup.write.setPrice([parseUnits(ethPrice.toFixed(2), 18)]);
}

async function snapshot(note?: string) {
  const [ta, td, u, br, sr, supply] = await Promise.all([
    pool.read.totalAssets(), pool.read.totalDebt(), pool.read.utilisation(), pool.read.borrowRate(), pool.read.supplyRate(), pool.read.totalSupply(),
  ]);
  const hf: Record<string, number | null> = {};
  for (const b of borrowers) {
    try {
      const h = await pool.read.healthFactor([b.account.address]);
      hf[NAMES.get(b.account.address)!] = h > 10n ** 30n ? null : Number(formatUnits(h, 18));
    } catch { hf[NAMES.get(b.account.address)!] = null; }
  }
  let source = "none";
  try { source = (await oracle.read.price([weth.address]))[1] === 0 ? "primary" : "backup"; } catch { source = "refused"; }
  days.push({
    day, ethPrice, source, note,
    totalAssets: Number(formatUnits(ta, 6)), totalDebt: Number(formatUnits(td, 6)), utilisation: Number(formatUnits(u, 18)),
    borrowRate: Number(formatUnits(br, 18)), supplyRate: Number(formatUnits(sr, 18)),
    sharePrice: supply === 0n ? 1 : Number(formatUnits(await pool.read.convertToAssets([10n ** 12n]), 6)), // tUSD per whole share
    healthFactors: hf,
  });
}

// Day 0: lenders fund the pool, borrowers post collateral and borrow.
await feeds();
for (const [i, w] of lenders.entries()) {
  const amt = [400_000, 250_000, 150_000][i]!;
  await usd.write.mint([w.account.address, usdAmt(amt)]);
  await send("deposit", w, () => pool.write.deposit([usdAmt(amt), w.account.address], { account: w.account }), `lends ${amt.toLocaleString()} tUSD`);
}
const plan = [
  { eth: 120, borrow: 200_000 }, { eth: 80, borrow: 170_000 }, { eth: 60, borrow: 90_000 }, { eth: 150, borrow: 120_000 },
];
for (const [i, w] of borrowers.entries()) {
  const p = plan[i]!;
  await weth.write.mint([w.account.address, ethAmt(p.eth)]);
  await send("depositCollateral", w, () => pool.write.depositCollateral([ethAmt(p.eth)], { account: w.account }), `posts ${p.eth} tETH as collateral`);
  await send("borrow", w, () => pool.write.borrow([usdAmt(p.borrow)], { account: w.account }), `borrows ${p.borrow.toLocaleString()} tUSD`);
}
await snapshot("Market opens");

// A made-up price path: drift, a wobble, a crash on day 60, a slow recovery.
const pathAt = (d: number) => {
  if (d < 55) return 3_000 + 120 * Math.sin(d / 6) + d * 2;
  if (d < 63) return 3_110 - (d - 54) * 120; // -30% over a week
  return 2_150 + (d - 63) * 9 + 60 * Math.sin(d / 5);
};

for (day = 1; day <= 120; day++) {
  await networkHelpers.time.increase(86_400);
  ethPrice = Math.round(pathAt(day) * 100) / 100;
  let note: string | undefined;

  if (day === 30) { primaryLive = false; note = "Primary ether feed stops updating"; }
  if (day === 33) { primaryLive = true; note = "Primary feed is back"; }
  await feeds();

  if (day === 30) {
    await send("borrow", borrowers[2]!, () => pool.write.borrow([usdAmt(5_000)], { account: borrowers[2]!.account }),
      "borrows 5,000 tUSD while the primary feed is stale: the backup feed prices it", "borrow");
  }
  if (day === 44) {
    // The backup feed misreports by 5%: the router refuses to pick one.
    await ethBackup.write.setPrice([parseUnits((ethPrice * 1.05).toFixed(2), 18)]);
    note = "The two ether feeds disagree by 5%";
    await send("borrow", borrowers[0]!, () => pool.write.borrow([usdAmt(10_000)], { account: borrowers[0]!.account }), "tries to borrow 10,000 tUSD", "borrow");
    await send("repay", borrowers[0]!, async () => {
      await usd.write.mint([borrowers[0]!.account.address, usdAmt(10_000)]);
      return pool.write.repay([borrowers[0]!.account.address, usdAmt(10_000)], { account: borrowers[0]!.account });
    }, "repays 10,000 tUSD: repaying never needs a price", "repay");
    // The feeds are left disagreeing until tomorrow's update, so nothing priced works today.
  }
  if (day === 20) {
    await send("borrow", borrowers[3]!, () => pool.write.borrow([usdAmt(150_000)], { account: borrowers[3]!.account }), "borrows another 150,000 tUSD", "borrow");
    note = "Borrowing passes 80% of the pool, and the borrow rate jumps";
  }
  if (day === 50) {
    await usd.write.mint([lenders[2]!.account.address, usdAmt(200_000)]);
    await send("deposit", lenders[2]!, () => pool.write.deposit([usdAmt(200_000), lenders[2]!.account.address], { account: lenders[2]!.account }), "lends another 200,000 tUSD, drawn by the high rate");
  }
  if (day === 75) {
    await send("withdraw", lenders[1]!, () => pool.write.withdraw([usdAmt(100_000), lenders[1]!.account.address, lenders[1]!.account.address], { account: lenders[1]!.account }), "withdraws 100,000 tUSD with interest earned");
  }

  // The keeper bot checks every borrower daily and liquidates any position below 1.0.
  for (const b of borrowers) {
    const hf = await pool.read.healthFactor([b.account.address]).catch(() => null);
    if (hf === null || hf >= 10n ** 18n) continue;
    const debt = await pool.read.debtOf([b.account.address]);
    await usd.write.mint([keeper.account.address, debt]);
    const r = await send("liquidate", keeper, () => pool.write.liquidate([b.account.address, debt], { account: keeper.account }),
      `liquidates ${NAMES.get(b.account.address)} (health ${Number(formatUnits(hf, 18)).toFixed(3)})`);
    if (r) {
      const logs = await pc.getContractEvents({ address: pool.address, abi: pool.abi, eventName: "Liquidated", fromBlock: r.blockNumber, toBlock: r.blockNumber });
      const a = logs[0]?.args;
      if (a) events[events.length - 1]!.text += `: repaid ${Number(formatUnits(a.repaid!, 6)).toLocaleString("en-US", { maximumFractionDigits: 0 })} tUSD, took ${Number(formatUnits(a.seized!, 18)).toFixed(2)} tETH`;
      const bad = await pc.getContractEvents({ address: pool.address, abi: pool.abi, eventName: "BadDebtWrittenOff", fromBlock: r.blockNumber, toBlock: r.blockNumber });
      if (bad[0]) events.push({ day, kind: "badDebt", text: `${Number(formatUnits(bad[0].args.amount!, 6)).toFixed(0)} tUSD of ${NAMES.get(b.account.address)}'s debt written off against lenders` });
    }
  }
  if (day === 62) note = "Ether has fallen about 30% in a week";
  await snapshot(note);
}

const out = {
  note: "Made-up market. Every figure comes from transactions on Hardhat's in-process EVM, run by scripts/simulate.ts.",
  generatedAt: new Date().toISOString(),
  contracts: { pool: pool.address, oracle: oracle.address, loanToken: usd.address, collateralToken: weth.address },
  params: { maxLtv: 0.75, liquidationThreshold: 0.8, liquidationBonus: 0.05, closeFactor: 0.5, kink: 0.8, baseRate: 0.005, slope1: 0.04, slope2: 0.75, heartbeatSeconds: 3600, maxDeviation: 0.02 },
  days, events,
  gas: Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, { calls: v.length, avg: Number(v.reduce((a, b) => a + b, 0n) / BigInt(v.length)), max: Number(v.reduce((a, b) => (b > a ? b : a), 0n)) }])),
};
writeFileSync(process.env.OUT ?? "site/data.json", JSON.stringify(out, null, 1));
console.log(`${days.length} days, ${events.length} events (${events.filter((e) => e.reverted).length} refused), ${events.filter((e) => e.kind === "liquidate" && !e.reverted).length} liquidations`);
for (const e of events.filter((x) => x.day > 0)) console.log(` day ${e.day} ${e.who ?? ""} ${e.text}${e.reverted ? ` -> ${e.reverted}` : ""}`);
