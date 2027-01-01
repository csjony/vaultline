<div align="center">

# Vaultline

**An over-collateralised lending pool (ERC-4626) with a price oracle that refuses to guess, tested with fuzzing and invariants, plus a time-locked vault program on Solana.**

<p><a href="https://csjony.github.io/vaultline/"><img alt="120-day simulation" src="https://img.shields.io/badge/Simulation-see%20it%20run-4f46e5?style=for-the-badge"></a></p>

<p><a href="https://github.com/csjony/vaultline/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/csjony/vaultline/actions/workflows/ci.yml/badge.svg"></a>
<a href="https://github.com/csjony/vaultline/actions/workflows/pages.yml"><img alt="Demo site build" src="https://github.com/csjony/vaultline/actions/workflows/pages.yml/badge.svg"></a><br>
<img alt="Solidity" src="https://img.shields.io/badge/Solidity%200.8.30-363636?style=flat-square&logo=solidity&logoColor=white">
<img alt="Hardhat" src="https://img.shields.io/badge/Hardhat%203-FFF100?style=flat-square&logo=hardhat&logoColor=black">
<img alt="OpenZeppelin" src="https://img.shields.io/badge/OpenZeppelin%205-4E5EE4?style=flat-square&logo=openzeppelin&logoColor=white">
<img alt="Chainlink feeds" src="https://img.shields.io/badge/Chainlink%20feeds-375BD2?style=flat-square&logo=chainlink&logoColor=white">
<img alt="viem" src="https://img.shields.io/badge/viem-1E1E20?style=flat-square">
<img alt="Slither" src="https://img.shields.io/badge/Slither-555555?style=flat-square">
<img alt="Solana" src="https://img.shields.io/badge/Solana-9945FF?style=flat-square&logo=solana&logoColor=white">
<img alt="Rust" src="https://img.shields.io/badge/Rust-000000?style=flat-square&logo=rust&logoColor=white">
<img alt="license MIT" src="https://img.shields.io/badge/license%20MIT-64748b?style=flat-square"></p>

</div>

> Portfolio project, built with AI-assisted engineering. Not audited and never deployed with real funds: it runs on local chains only, and every token, price and person in the simulation is made up.

![Vaultline market replay: a day slider drives the ether price with the oracle's source, borrowers' health, rates and the transactions of the run](docs/walkthrough.gif)

Lenders deposit a dollar token and get ERC-4626 shares that grow as borrowers pay interest. Borrowers post ether as collateral and borrow up to 75% of its value; past 80%, anyone can repay half the loan and take collateral worth 5% more. The rate follows utilisation and climbs steeply past 80%, so lenders can always get out. Every price comes through `OracleRouter`, which would rather stop the pool than use a price it can't trust, and repaying a loan never needs a price at all.

The [simulation page](https://csjony.github.io/vaultline/) is 120 made-up days run as real transactions on Hardhat's in-process EVM in CI: a stalled feed, two feeds that disagree, a 30% crash and a keeper bot's liquidations, with the gas each call took.

## For reviewers

**What it shows, in 30 seconds**

- Oracle handling of the kind that has cost protocols real money: staleness against each feed's heartbeat, non-positive and carried-over rounds, timestamps from the future, a reverting feed, a backup feed with a deviation check, and the L2 sequencer uptime check with a grace period.
- Lending maths done carefully: debt as scaled shares of a borrow index (ray precision), rounding that always favours the pool, a kinked rate model, close factor, liquidation bonus, and bad debt written off against lenders instead of carried as a fiction.
- Testing beyond the happy path: fuzz tests on the borrowing limit and repayment, and invariant tests that drive random sequences of lending, borrowing, price moves, time and liquidations, then check the books still balance.
- A launch plan, not only contracts: a deployment module that gives both contracts to a timelock, a guardian that can pause at once and do nothing else, and a test that runs the whole hand-over.
- Solana done with its known traps in mind: the checks programs must do themselves (signer, owner program, PDA re-derivation, the real clock sysvar, rent), an address that a stranger can't block by sending it lamports first, and a closed account that can't be revived within its own transaction.

**Code worth reading**

| File | Why |
| --- | --- |
| [`contracts/oracle/OracleRouter.sol`](contracts/oracle/OracleRouter.sol) | Every check a Chainlink price needs before it can be trusted |
| [`contracts/LendingPool.sol`](contracts/LendingPool.sol) | ERC-4626 shares, the borrow index, limits, liquidation and bad debt |
| [`test/solidity/Invariants.t.sol`](test/solidity/Invariants.t.sol) | The handler and the properties that must survive any sequence of calls |
| [`test/solidity/LendingPool.t.sol`](test/solidity/LendingPool.t.sol) | Unit and fuzz tests, including the first-depositor inflation attack |
| [`ignition/modules/Vaultline.ts`](ignition/modules/Vaultline.ts) | The deployment: feeds, timelock, guardian, two-step hand-over |
| [`scripts/simulate.ts`](scripts/simulate.ts) | The 120-day market, driven through viem like a front end or keeper would |
| [`solana/src/processor.rs`](solana/src/processor.rs) | The Solana vault: PDA creation by CPI, deposits, time-locked withdrawals |

## The oracle

`OracleRouter.price(asset)` returns a USD price with 18 decimals, or reverts. A feed's answer counts only if all of these hold:

| Check | Why |
| --- | --- |
| `answer > 0` | A zero or negative price would value collateral at nothing, or overflow |
| `updatedAt != 0` and not in the future | An incomplete round, or a clock problem |
| `block.timestamp - updatedAt <= heartbeat` | A feed that stopped updating keeps reporting its last price |
| `answeredInRound >= roundId` | The answer was carried over from an earlier round |
| The call doesn't revert | A paused or deprecated feed counts as no price, so the backup is tried |

With a backup feed, both fresh feeds must agree within a set tolerance (2% here) or the router reverts with `FeedsDisagree`: when two sources contradict each other, neither is safe to act on. If only one is fresh, that one is used. On an L2, the router also refuses prices while the sequencer is down and for an hour after it comes back, so nobody is liquidated on prices they had no chance to react to.

## The pool

| Parameter | Here | Checked on setting |
| --- | --- | --- |
| Maximum loan-to-value | 75% | below the liquidation threshold |
| Liquidation threshold | 80% | threshold times (1 + bonus) below 100%, so a liquidation never takes more than the debt's worth |
| Liquidation bonus | 5% | |
| Close factor | 50% | the whole debt when what's left is under $100 |
| Rate model | 0.5% + 4% to 80% utilisation, then + 75% | kink strictly between 0 and 100% |

- **Shares:** ERC-4626 with a 6-decimal virtual offset, which makes the classic first-depositor inflation attack cost the attacker far more than it could take; a test proves the victim keeps their deposit.
- **Debt:** each position stores debt divided by a growing index, so interest accrues for everyone in one storage write. New debt rounds up and repayments round down.
- **Bad debt:** when a liquidation takes a position's last collateral, any debt left is written off at once, so lenders' share price shows the loss instead of hiding it.
- **Pause:** stops deposits, collateral and new loans; repaying, liquidating and withdrawing stay open, so a pause can never trap anyone's money. The owner or a guardian can pause; only the owner can open again.
- **Safety:** `nonReentrant` on every state change, `SafeERC20`, checks before effects before transfers, custom errors, and `Ownable2Step` for the admin.

## Who is in charge

The owner can change the risk limits, the rate model and the oracle, which is enough power to hurt people. So the deployment module doesn't leave it with a key:

| Role | Can | Can't |
| --- | --- | --- |
| Timelock (owner), run by a multisig | change parameters, unpause, name the guardian, each announced on-chain two days ahead | act sooner |
| Guardian | pause new risk at once | unpause, change anything, touch funds |
| Deployer | nothing, once the multisig has accepted ownership through the timelock | |

```bash
npx hardhat ignition deploy ignition/modules/Vaultline.ts --network <name> --parameters ignition/parameters/example.json --verify
```

`test/node/deploy.test.ts` runs that module on the in-process chain, then the multisig's hand-over, a change before its time (refused), the guardian's pause and the unpause.

**Known limits.** This is a portfolio project: it has been tested and scanned with Slither, never audited, and it runs on local chains only. It expects plain ERC-20 tokens: not ones that take a fee on transfer, or whose balances change by themselves. Lenders carry the loss of a crash that outruns the liquidators; there's no reserve fund.

## Tests

```bash
npm ci
npx hardhat test                  # Solidity unit, fuzz and invariant tests, then the viem test
npx hardhat run scripts/simulate.ts
cd solana && cargo build-sbf && cargo test
```

| Suite | What |
| --- | --- |
| `OracleRouter.t.sol` | decimals, staleness, bad rounds, fallback, deviation (fuzzed at the boundary), sequencer and grace period, configuration |
| `LendingPool.t.sol` | the full lend-borrow-repay cycle, limits, interest over a year, the kink, withdrawal limits, liquidation, bad debt, no-price behaviour, pause and guardian, inflation attack; fuzzing of the borrow limit and of repayment |
| `Invariants.t.sol` | 128 random sequences of 50 calls: positions' debts cover the pool's, scaled debts add up, collateral is all accounted for, shares never claim more than the pool holds, lenders are whole without bad debt |
| `test/node/pool.test.ts` | the same flow end to end through viem, reading events |
| `test/node/deploy.test.ts` | the deployment module, the hand-over to the timelock, and what each role can and can't do |
| `solana/tests` | instruction encoding, PDAs, the lock, withdraw and close on hand-built accounts, a fake clock, a vault at the wrong address or owned by another program; then the program on LiteSVM, built for the chain: the full cycle, lamports sent ahead, closing and reopening |

The Solidity tests are written in Solidity, Foundry style, and run on Hardhat 3's EDR. CI also runs Slither and fails on any high-severity finding.

## The Solana program

A vault that holds SOL until a date its owner picks, at a program-derived address seeded by the owner's key:

| Instruction | Who | Does |
| --- | --- | --- |
| `Open { unlock_at }` | owner | funds, allocates and takes over the vault account by CPI to the system program, signed with the PDA's seeds; works even if somebody sent the address lamports first, which `create_account` refuses |
| `Deposit { lamports }` | anyone | transfers SOL in by CPI |
| `Withdraw { lamports }` | owner, after unlock | moves lamports out directly (the program owns the account), keeping it rent-exempt |
| `Close` | owner, after unlock | returns everything, including the rent, empties the account and hands it back to the system program |

The program checks what the runtime leaves to it: the signer, that the vault is owned by this program and sits at its owner's PDA (re-derived from the stored bump), that the system program is the real one, and that the time comes from the real clock sysvar, not an account the caller made up.

## Layout

```
contracts/
  LendingPool.sol         the pool
  oracle/OracleRouter.sol price checks, fallback, sequencer
  interfaces/             the Chainlink feed interface
  mocks/                  tokens and feeds for tests and the simulation
ignition/                 the deployment module and example parameters
test/solidity/            unit, fuzz and invariant tests (Solidity)
test/node/                end-to-end and deployment tests (viem)
scripts/simulate.ts       the 120-day market
site/                     the simulation page
solana/                   the time-locked vault program (Rust)
```

## What I'd add next

- An isolated-market factory, so each collateral has its own risk parameters and failure can't spread
- A TWAP from a DEX as a sanity bound on the Chainlink price
- Formal checks of the core accounting with Certora or Halmos
- An Anchor version of the Solana program, with a client in TypeScript
