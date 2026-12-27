// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
}

interface IUniswapV3Pool {
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

/// @title CeloFlashArb
/// @notice Safety-locked single-step borrow-and-repay helper for Celo Mainnet.
/// @dev Borrows tokens from a Uniswap v3 pool, fills an external Textile LimitOrderReactor quote,
///      repays the pool, and sends pure leftover profit straight to the owner.
///      If the profit check fails, the ENTIRE step cancels automatically so you never owe anything.
contract CeloFlashArb {
    address public immutable owner;
    address public constant REACTOR = 0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3;

    address private activePool;

    event ArbExecuted(address indexed repayToken, uint256 amountOwed, uint256 netProfit);

    error NotOwner();
    error AlreadyActive();
    error UnauthorizedCallback();
    error ApproveFailed();
    error TextileExecFailed();
    error InsufficientProfit(uint256 available, uint256 required);
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor() {
        owner = msg.sender;
    }

    /// @notice Starts an exact-output instant borrow from a Uniswap v3 pool and settles on Textile.
    /// @param pool Uniswap v3 pool to borrow from.
    /// @param zeroForOne true when borrowing token1 & repaying token0; false when borrowing token0 & repaying token1.
    /// @param borrowAmount Exact raw amount of borrowToken to receive before filling Textile.
    /// @param sqrtPriceLimitX96 Price boundary passed to Uniswap v3 swap().
    /// @param borrowToken Token received from the pool and sold into Textile.
    /// @param repayToken Token received back from Textile and repaid to the pool.
    /// @param minProfit Minimum raw net profit required in repayToken (reverts otherwise).
    /// @param reactorCalldata Signed calldata returned by Textile /v2/rfq/request.
    function executeTextileFlashArb(
        address pool,
        bool zeroForOne,
        uint256 borrowAmount,
        uint160 sqrtPriceLimitX96,
        address borrowToken,
        address repayToken,
        uint256 minProfit,
        bytes calldata reactorCalldata
    ) external onlyOwner {
        if (activePool != address(0)) revert AlreadyActive();
        activePool = pool;

        bytes memory data = abi.encode(borrowToken, repayToken, borrowAmount, minProfit, reactorCalldata);
        // Negative amountSpecified = exact-output flash swap: pool sends borrowAmount FIRST.
        IUniswapV3Pool(pool).swap(address(this), zeroForOne, -int256(borrowAmount), sqrtPriceLimitX96, data);

        activePool = address(0);
    }

    /// @notice Called strictly by activePool during executeTextileFlashArb.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        if (msg.sender != activePool || activePool == address(0)) revert UnauthorizedCallback();

        (
            address borrowToken,
            address repayToken,
            uint256 borrowAmount,
            uint256 minProfit,
            bytes memory reactorCalldata
        ) = abi.decode(data, (address, address, uint256, uint256, bytes));

        // Reset allowance first for strict ERC-20 compatibility, then approve exact amount to Textile Reactor.
        _safeApprove(borrowToken, REACTOR, 0);
        _safeApprove(borrowToken, REACTOR, borrowAmount);

        (bool ok, ) = REACTOR.call(reactorCalldata);
        if (!ok) revert TextileExecFailed();

        // Clear any leftover approval immediately.
        _safeApprove(borrowToken, REACTOR, 0);

        uint256 amountOwed = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        uint256 bal = IERC20(repayToken).balanceOf(address(this));
        uint256 required = amountOwed + minProfit;
        if (bal < required) revert InsufficientProfit(bal, required);

        // Repay the pool first.
        _safeTransfer(repayToken, msg.sender, amountOwed);

        // Send 100% of leftover net profit straight to the owner's wallet.
        uint256 profit = bal - amountOwed;
        if (profit > 0) {
            _safeTransfer(repayToken, owner, profit);
        }

        emit ArbExecuted(repayToken, amountOwed, profit);
    }

    /// @notice Safety escape hatch so dust tokens can never stay trapped inside the contract.
    function rescueToken(address token) external onlyOwner {
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal > 0) {
            _safeTransfer(token, owner, bal);
        }
    }

    function _safeApprove(address token, address spender, uint256 value) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20.approve.selector, spender, value));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }

    function _safeTransfer(address token, address to, uint256 value) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, value));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
