// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20, IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {OracleRouter} from "./oracle/OracleRouter.sol";

/// @title LendingPool
/// @notice An over-collateralised lending pool for one loan asset (say, a stablecoin) against
///         one collateral asset (say, wrapped ether).
///
///         Lenders deposit the loan asset and receive ERC-4626 shares, which grow as borrowers
///         pay interest. Borrowers post collateral and borrow up to a loan-to-value limit. When
///         a position's debt passes the liquidation threshold, anyone can repay part of it and
///         take collateral worth a little more than they repaid. Interest follows utilisation,
///         rising steeply past a kink so lenders can always get their money back out.
///
///         Every price comes from OracleRouter, which refuses stale or disputed prices. Without a
///         price, borrowing, withdrawing collateral and liquidating stop; repaying never does.
contract LendingPool is ERC4626, ReentrancyGuard, Pausable, Ownable2Step {
    using SafeERC20 for IERC20;
    using Math for uint256;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant RAY = 1e27;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant YEAR = 365 days;

    struct RiskParams {
        uint16 maxLtvBps; // borrowing limit, e.g. 75%
        uint16 liquidationThresholdBps; // liquidatable past this, e.g. 80%
        uint16 liquidationBonusBps; // liquidator's reward, e.g. 5%
        uint16 closeFactorBps; // share of the debt one liquidation may repay, e.g. 50%
    }

    struct RateModel {
        uint64 baseRate; // per year, WAD
        uint64 slope1; // per year, WAD, up to the kink
        uint64 slope2; // per year, WAD, past the kink
        uint64 kink; // utilisation, WAD
    }

    IERC20 public immutable collateral;
    uint8 internal immutable collateralDecimals;
    uint8 internal immutable loanDecimals;
    OracleRouter public oracle;
    RiskParams public risk;
    RateModel public rates;

    /// @notice Debt grows by this index; a position stores debt divided by the index at the time.
    uint256 public borrowIndex = RAY;
    uint40 public lastAccrual;
    uint256 public totalScaledDebt;
    /// @notice Debt written off when a position's collateral ran out; lenders absorbed it.
    uint256 public totalBadDebt;

    /// @notice May pause, and nothing else. The owner is meant to be a timelock, which is too slow
    ///         for an emergency; stopping new risk is the one thing that can't wait.
    address public guardian;

    mapping(address => uint256) public collateralOf;
    mapping(address => uint256) public scaledDebtOf;

    event CollateralDeposited(address indexed user, uint256 amount);
    event CollateralWithdrawn(address indexed user, uint256 amount);
    event Borrowed(address indexed user, uint256 amount);
    event Repaid(address indexed payer, address indexed user, uint256 amount);
    event Liquidated(address indexed liquidator, address indexed user, uint256 repaid, uint256 seized);
    event BadDebtWrittenOff(address indexed user, uint256 amount);
    event Accrued(uint256 borrowIndex, uint256 ratePerYear);
    event RiskParamsSet(RiskParams params);
    event RateModelSet(RateModel model);
    event OracleSet(address oracle);
    event GuardianSet(address guardian);

    error ZeroAmount();
    error ExceedsBorrowLimit(uint256 debtValue, uint256 limit);
    error InsufficientLiquidity(uint256 available);
    error PositionHealthy(uint256 healthFactor);
    error NotEnoughCollateral();
    error BadParams();
    error NotGuardian();

    constructor(
        IERC20Metadata loanAsset,
        IERC20Metadata collateralAsset,
        OracleRouter oracle_,
        RiskParams memory risk_,
        RateModel memory rates_,
        address owner_
    )
        ERC20(string.concat("Vaultline ", loanAsset.symbol()), string.concat("vl", loanAsset.symbol()))
        ERC4626(loanAsset)
        Ownable(owner_)
    {
        // With one token on both sides, borrowers' collateral would count as lenders' cash.
        if (address(loanAsset) == address(collateralAsset)) revert BadParams();
        collateral = collateralAsset;
        collateralDecimals = collateralAsset.decimals();
        loanDecimals = loanAsset.decimals();
        oracle = oracle_;
        _setRisk(risk_);
        _setRates(rates_);
        lastAccrual = uint40(block.timestamp);
    }

    // ---------------------------------------------------------------- lenders (ERC-4626)

    /// @notice Cash in the pool plus what borrowers owe, interest included up to now.
    function totalAssets() public view override returns (uint256) {
        return _cash() + totalScaledDebt.mulDiv(_currentIndex(), RAY);
    }

    /// @notice Lenders can take out only what isn't lent.
    function maxWithdraw(address owner_) public view override returns (uint256) {
        return Math.min(super.maxWithdraw(owner_), _cash());
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        return Math.min(super.maxRedeem(owner_), convertToShares(_cash()));
    }

    function maxDeposit(address) public view override returns (uint256) {
        return paused() ? 0 : type(uint256).max;
    }

    function maxMint(address) public view override returns (uint256) {
        return paused() ? 0 : type(uint256).max;
    }

    /// @dev Six decimals of virtual shares make the first-depositor inflation attack cost the
    ///      attacker a million times what it could take.
    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares) internal override nonReentrant {
        _accrue();
        super._deposit(caller, receiver, assets, shares);
    }

    function _withdraw(address caller, address receiver, address owner_, uint256 assets, uint256 shares)
        internal
        override
        nonReentrant
    {
        _accrue();
        super._withdraw(caller, receiver, owner_, assets, shares);
    }

    // ---------------------------------------------------------------- borrowers

    function depositCollateral(uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        collateralOf[msg.sender] += amount;
        collateral.safeTransferFrom(msg.sender, address(this), amount);
        emit CollateralDeposited(msg.sender, amount);
    }

    function withdrawCollateral(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _accrue();
        uint256 c = collateralOf[msg.sender];
        if (amount > c) revert NotEnoughCollateral();
        collateralOf[msg.sender] = c - amount;
        _requireWithinLimit(msg.sender);
        collateral.safeTransfer(msg.sender, amount);
        emit CollateralWithdrawn(msg.sender, amount);
    }

    function borrow(uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        _accrue();
        uint256 cash = _cash();
        if (amount > cash) revert InsufficientLiquidity(cash);
        // Round the new debt up, so a borrower can never owe less than they took.
        uint256 scaled = amount.mulDiv(RAY, borrowIndex, Math.Rounding.Ceil);
        scaledDebtOf[msg.sender] += scaled;
        totalScaledDebt += scaled;
        _requireWithinLimit(msg.sender);
        IERC20(asset()).safeTransfer(msg.sender, amount);
        emit Borrowed(msg.sender, amount);
    }

    /// @notice Repay `amount` of `user`'s debt (type(uint256).max for all of it). Works while
    ///         paused and without a price, so nobody is ever stuck in a loan.
    function repay(address user, uint256 amount) external nonReentrant returns (uint256 paid) {
        _accrue();
        paid = _reduceDebt(user, amount);
        if (paid == 0) revert ZeroAmount();
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), paid);
        emit Repaid(msg.sender, user, paid);
    }

    /// @notice Repay up to the close factor of an unhealthy position and take its collateral at
    ///         the oracle price plus the liquidation bonus.
    function liquidate(address user, uint256 repayAmount) external nonReentrant returns (uint256 repaid, uint256 seized) {
        if (repayAmount == 0) revert ZeroAmount();
        _accrue();
        uint256 hf = healthFactor(user);
        if (hf >= WAD) revert PositionHealthy(hf);

        uint256 debt = debtOf(user);
        uint256 cap = debt.mulDiv(risk.closeFactorBps, BPS);
        // A small remainder isn't worth anyone's gas, so let a liquidator clear it entirely.
        if (_value(asset(), debt, loanDecimals) < 100 * WAD) cap = debt;
        repaid = Math.min(repayAmount, cap);

        (uint256 loanPrice,) = oracle.price(asset());
        (uint256 collPrice,) = oracle.price(address(collateral));
        // collateral to seize = repaid value * (1 + bonus) / collateral price
        seized = repaid.mulDiv(loanPrice, 10 ** loanDecimals).mulDiv(BPS + risk.liquidationBonusBps, BPS).mulDiv(
            10 ** collateralDecimals, collPrice
        );
        uint256 available = collateralOf[user];
        if (seized > available) {
            // Not enough collateral left: take all of it, at a price that keeps the bonus.
            seized = available;
            repaid = available.mulDiv(collPrice, 10 ** collateralDecimals).mulDiv(BPS, BPS + risk.liquidationBonusBps).mulDiv(
                10 ** loanDecimals, loanPrice, Math.Rounding.Ceil
            );
            repaid = Math.min(repaid, debt);
        }

        collateralOf[user] = available - seized;
        _reduceDebt(user, repaid);
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), repaid);
        collateral.safeTransfer(msg.sender, seized);
        emit Liquidated(msg.sender, user, repaid, seized);

        // Debt with no collateral behind it can never be repaid by liquidation: write it off
        // now, so lenders' share price reflects it instead of carrying a fiction.
        if (collateralOf[user] == 0 && scaledDebtOf[user] != 0) {
            uint256 bad = debtOf(user);
            totalScaledDebt -= scaledDebtOf[user];
            scaledDebtOf[user] = 0;
            totalBadDebt += bad;
            emit BadDebtWrittenOff(user, bad);
        }
    }

    // ---------------------------------------------------------------- views

    function debtOf(address user) public view returns (uint256) {
        return scaledDebtOf[user].mulDiv(_currentIndex(), RAY, Math.Rounding.Ceil);
    }

    function totalDebt() external view returns (uint256) {
        return totalScaledDebt.mulDiv(_currentIndex(), RAY);
    }

    /// @notice Collateral value times the liquidation threshold, over debt value; below 1e18 the
    ///         position can be liquidated. type(uint256).max with no debt.
    function healthFactor(address user) public view returns (uint256) {
        uint256 debt = debtOf(user);
        if (debt == 0) return type(uint256).max;
        uint256 debtValue = _value(asset(), debt, loanDecimals);
        uint256 collValue = _value(address(collateral), collateralOf[user], collateralDecimals);
        return collValue.mulDiv(risk.liquidationThresholdBps, BPS).mulDiv(WAD, debtValue);
    }

    /// @notice How much more `user` could borrow now, in the loan asset.
    function borrowable(address user) external view returns (uint256) {
        uint256 limit = _value(address(collateral), collateralOf[user], collateralDecimals).mulDiv(risk.maxLtvBps, BPS);
        uint256 debtValue = _value(asset(), debtOf(user), loanDecimals);
        if (debtValue >= limit) return 0;
        (uint256 loanPrice,) = oracle.price(asset());
        return Math.min((limit - debtValue).mulDiv(10 ** loanDecimals, loanPrice), _cash());
    }

    function utilisation() public view returns (uint256) {
        uint256 debt = totalScaledDebt.mulDiv(_currentIndex(), RAY);
        uint256 total = _cash() + debt;
        return total == 0 ? 0 : debt.mulDiv(WAD, total);
    }

    /// @notice The borrow rate per year at the current utilisation, WAD.
    function borrowRate() public view returns (uint256) {
        return _rateAt(utilisation());
    }

    /// @notice What lenders earn per year: the borrow rate times utilisation.
    function supplyRate() external view returns (uint256) {
        uint256 u = utilisation();
        return _rateAt(u).mulDiv(u, WAD);
    }

    // ---------------------------------------------------------------- owner

    function setRiskParams(RiskParams calldata p) external onlyOwner { _setRisk(p); }

    function setRateModel(RateModel calldata m) external onlyOwner {
        _accrue(); // interest so far at the old rates
        _setRates(m);
    }

    function setOracle(OracleRouter o) external onlyOwner {
        oracle = o;
        emit OracleSet(address(o));
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
        emit GuardianSet(g);
    }

    /// @notice Stops new deposits, collateral and loans. Repaying, liquidating and withdrawing
    ///         stay open, so a pause can never trap anyone's money. Only the owner can undo it.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardian();
        _pause();
    }

    function unpause() external onlyOwner { _unpause(); }

    // ---------------------------------------------------------------- internal

    function _accrue() internal {
        if (block.timestamp == lastAccrual) return;
        borrowIndex = _currentIndex();
        lastAccrual = uint40(block.timestamp);
        emit Accrued(borrowIndex, borrowRate());
    }

    function _currentIndex() internal view returns (uint256) {
        uint256 dt = block.timestamp - lastAccrual;
        if (dt == 0 || totalScaledDebt == 0) return borrowIndex;
        uint256 debt = totalScaledDebt.mulDiv(borrowIndex, RAY);
        uint256 cash = _cash();
        uint256 u = debt.mulDiv(WAD, cash + debt);
        // Simple interest between accruals; any interaction compounds it.
        uint256 growth = _rateAt(u) * dt * (RAY / WAD) / YEAR;
        return borrowIndex.mulDiv(RAY + growth, RAY);
    }

    function _rateAt(uint256 u) internal view returns (uint256) {
        RateModel memory m = rates;
        if (u <= m.kink) return m.baseRate + uint256(m.slope1).mulDiv(u, m.kink);
        return m.baseRate + m.slope1 + uint256(m.slope2).mulDiv(u - m.kink, WAD - m.kink);
    }

    function _reduceDebt(address user, uint256 amount) internal returns (uint256 paid) {
        uint256 debt = debtOf(user);
        paid = Math.min(amount, debt);
        if (paid == 0) return 0;
        uint256 scaled = paid == debt ? scaledDebtOf[user] : paid.mulDiv(RAY, borrowIndex);
        scaledDebtOf[user] -= scaled;
        totalScaledDebt -= scaled;
    }

    function _requireWithinLimit(address user) internal view {
        uint256 debt = debtOf(user);
        if (debt == 0) return;
        uint256 debtValue = _value(asset(), debt, loanDecimals);
        uint256 limit = _value(address(collateral), collateralOf[user], collateralDecimals).mulDiv(risk.maxLtvBps, BPS);
        if (debtValue > limit) revert ExceedsBorrowLimit(debtValue, limit);
    }

    function _value(address token, uint256 amount, uint8 decimals_) internal view returns (uint256) {
        (uint256 p,) = oracle.price(token);
        return amount.mulDiv(p, 10 ** decimals_);
    }

    function _cash() internal view returns (uint256) {
        return IERC20(asset()).balanceOf(address(this));
    }

    function _setRisk(RiskParams memory p) internal {
        if (
            p.maxLtvBps == 0 || p.maxLtvBps >= p.liquidationThresholdBps || p.liquidationThresholdBps >= BPS
                || uint256(p.liquidationThresholdBps) * (BPS + p.liquidationBonusBps) >= BPS * BPS || p.closeFactorBps == 0
                || p.closeFactorBps > BPS
        ) revert BadParams();
        risk = p;
        emit RiskParamsSet(p);
    }

    function _setRates(RateModel memory m) internal {
        if (m.kink == 0 || m.kink >= WAD || m.baseRate + m.slope1 + m.slope2 > 10 * WAD) revert BadParams();
        rates = m;
        emit RateModelSet(m);
    }
}
