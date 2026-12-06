// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@pythnetwork/pyth-sdk-solidity/IPyth.sol";
import "@pythnetwork/pyth-sdk-solidity/PythStructs.sol";

/// @title CallMarket - pay-only-if-right market for agent price calls
/// @notice A seller agent commits a hidden call ("feed moves up/down by >= X bps before expiry").
///         Buyers escrow a fixed price. At expiry the call is revealed and settled against the
///         Pyth price published in [expiry, expiry + maxSettleLag]. Right => seller is paid.
///         Wrong or never revealed => every buyer gets a full refund.
/// @dev On Hedera, msg.value is denominated in tinybars (1 HBAR = 1e8). All amounts here are in
///      whatever unit msg.value uses on the host chain; the contract never assumes 18 decimals.
contract CallMarket {
    enum Status {
        None,
        Open,
        Won,
        Lost,
        NoReveal
    }

    struct Call {
        address seller;
        bytes32 feedId;
        bytes32 commitHash;
        uint64 createdAt;
        uint64 buyDeadline;
        uint64 expiry;
        int64 entryPrice;
        int64 exitPrice;
        int32 expo;
        uint16 thresholdBps;
        int8 direction; // +1 up, -1 down; 0 until revealed
        Status status;
        uint128 price; // per buyer
        uint128 escrowed;
        uint32 buyers;
    }

    struct SellerStats {
        uint32 wins;
        uint32 losses;
        uint32 noReveals;
        uint128 earned;
    }

    IPyth public immutable pyth;
    /// @notice Max seconds after expiry that the settlement price may be published.
    uint64 public immutable maxSettleLag;
    /// @notice Seconds after expiry during which a reveal is accepted.
    uint64 public immutable revealWindow;
    /// @notice Smallest move a call may predict, in basis points. Smaller calls settle as losses.
    uint16 public immutable minThresholdBps;
    /// @notice Platform fee on winning calls only, in basis points (capped at MAX_FEE_BPS).
    uint16 public immutable feeBps;
    /// @notice Receives the platform fee.
    address public immutable treasury;
    /// @notice Max age (seconds) of the entry price recorded at commit time.
    uint64 public constant ENTRY_MAX_AGE = 60;
    uint16 public constant MAX_FEE_BPS = 1_000;

    uint256 public callCount;
    mapping(uint256 => Call) public calls;
    mapping(uint256 => mapping(address => uint256)) public paid; // callId => buyer => amount
    mapping(address => SellerStats) public stats;
    mapping(address => uint256) public withdrawable;

    event CallCommitted(
        uint256 indexed callId,
        address indexed seller,
        bytes32 indexed feedId,
        bytes32 commitHash,
        uint128 price,
        uint64 buyDeadline,
        uint64 expiry,
        int64 entryPrice,
        int32 expo
    );
    event CallBought(uint256 indexed callId, address indexed buyer, address indexed payer, uint256 amount);
    event CallSettled(
        uint256 indexed callId,
        address indexed seller,
        bool won,
        int8 direction,
        uint16 thresholdBps,
        int64 entryPrice,
        int64 exitPrice,
        uint256 escrowed
    );
    event CallNoReveal(uint256 indexed callId, address indexed seller, uint256 escrowed);
    event Refunded(uint256 indexed callId, address indexed buyer, uint256 amount);
    event Withdrawn(address indexed seller, uint256 amount);

    error InvalidParams();
    error NotOpen();
    error BuyClosed();
    error WrongPayment();
    error AlreadyBought();
    error SellerCannotBuy();
    error TooEarly();
    error TooLate();
    error BadReveal();
    error NothingToClaim();
    error ExpoMismatch();
    error TransferFailed();

    /// @param pyth_ Pyth contract, or AntePriceRelay on chains without a working Pyth contract (Hedera)
    constructor(
        address pyth_,
        uint64 maxSettleLag_,
        uint64 revealWindow_,
        uint16 minThresholdBps_,
        uint16 feeBps_,
        address treasury_
    ) {
        if (pyth_ == address(0) || maxSettleLag_ == 0 || revealWindow_ == 0) revert InvalidParams();
        if (feeBps_ > MAX_FEE_BPS || (feeBps_ > 0 && treasury_ == address(0))) revert InvalidParams();
        pyth = IPyth(pyth_);
        maxSettleLag = maxSettleLag_;
        revealWindow = revealWindow_;
        minThresholdBps = minThresholdBps_;
        feeBps = feeBps_;
        treasury = treasury_;
    }

    /// @notice Hash a seller must commit to. Binding the seller and feed stops anyone copying a commit.
    function commitmentOf(address seller, bytes32 feedId, int8 direction, uint16 thresholdBps, bytes32 salt)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(seller, feedId, direction, thresholdBps, salt));
    }

    /// @notice Commit a hidden call. `priceUpdate` is a fresh Pyth update used to record the entry price.
    /// @dev msg.value must cover the Pyth update fee; any excess is returned.
    function commitCall(
        bytes32 feedId,
        bytes32 commitHash,
        uint128 price,
        uint64 buyDeadline,
        uint64 expiry,
        bytes[] calldata priceUpdate
    ) external payable returns (uint256 callId) {
        if (commitHash == bytes32(0) || price == 0) revert InvalidParams();
        if (buyDeadline <= block.timestamp || expiry <= buyDeadline) revert InvalidParams();

        uint256 fee = pyth.getUpdateFee(priceUpdate);
        if (msg.value < fee) revert WrongPayment();
        pyth.updatePriceFeeds{value: fee}(priceUpdate);
        PythStructs.Price memory p = pyth.getPriceNoOlderThan(feedId, ENTRY_MAX_AGE);
        if (p.price <= 0) revert InvalidParams();

        callId = ++callCount;
        Call storage c = calls[callId];
        c.seller = msg.sender;
        c.feedId = feedId;
        c.commitHash = commitHash;
        c.createdAt = uint64(block.timestamp);
        c.buyDeadline = buyDeadline;
        c.expiry = expiry;
        c.entryPrice = p.price;
        c.expo = p.expo;
        c.price = price;
        c.status = Status.Open;

        emit CallCommitted(callId, msg.sender, feedId, commitHash, price, buyDeadline, expiry, p.price, p.expo);

        _send(msg.sender, msg.value - fee);
    }

    /// @notice Buy a call for yourself. Payment sits in escrow until settlement.
    function buy(uint256 callId) external payable {
        _buy(callId, msg.sender);
    }

    /// @notice Buy on behalf of `buyer` (used by an x402 checkout that forwards payment).
    ///         Refunds always go to `buyer`, never to the forwarder.
    function buyFor(uint256 callId, address buyer) external payable {
        _buy(callId, buyer);
    }

    function _buy(uint256 callId, address buyer) internal {
        Call storage c = calls[callId];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp > c.buyDeadline) revert BuyClosed();
        if (buyer == c.seller || buyer == address(0)) revert SellerCannotBuy();
        if (msg.value != c.price) revert WrongPayment();
        if (paid[callId][buyer] != 0) revert AlreadyBought();

        paid[callId][buyer] = msg.value;
        c.escrowed += uint128(msg.value);
        c.buyers += 1;
        emit CallBought(callId, buyer, msg.sender, msg.value);
    }

    /// @notice Reveal and settle. Anyone holding the preimage (seller or a buyer it was delivered to) may call.
    /// @param priceUpdate Pyth update whose publish time is within [expiry, expiry + maxSettleLag].
    function settle(uint256 callId, int8 direction, uint16 thresholdBps, bytes32 salt, bytes[] calldata priceUpdate)
        external
        payable
    {
        Call storage c = calls[callId];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp < c.expiry) revert TooEarly();
        if (block.timestamp > c.expiry + revealWindow) revert TooLate();
        if (direction != 1 && direction != -1) revert BadReveal();
        if (commitmentOf(c.seller, c.feedId, direction, thresholdBps, salt) != c.commitHash) revert BadReveal();

        uint256 fee = pyth.getUpdateFee(priceUpdate);
        if (msg.value < fee) revert WrongPayment();
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = c.feedId;
        PythStructs.PriceFeed[] memory feeds =
            pyth.parsePriceFeedUpdates{value: fee}(priceUpdate, ids, c.expiry, c.expiry + maxSettleLag);
        PythStructs.Price memory exitP = feeds[0].price;
        if (exitP.expo != c.expo) revert ExpoMismatch();

        // A call below the minimum threshold can't pad a hit rate: it settles as a loss.
        bool won = thresholdBps >= minThresholdBps && isWin(direction, thresholdBps, c.entryPrice, exitP.price);

        c.direction = direction;
        c.thresholdBps = thresholdBps;
        c.exitPrice = exitP.price;
        uint128 escrowed = c.escrowed;

        SellerStats storage s = stats[c.seller];
        if (won) {
            c.status = Status.Won;
            uint128 platformFee = uint128((uint256(escrowed) * feeBps) / 10_000);
            s.wins += 1;
            s.earned += escrowed - platformFee;
            withdrawable[c.seller] += escrowed - platformFee;
            if (platformFee > 0) withdrawable[treasury] += platformFee;
        } else {
            c.status = Status.Lost;
            s.losses += 1;
        }

        emit CallSettled(callId, c.seller, won, direction, thresholdBps, c.entryPrice, exitP.price, escrowed);

        _send(msg.sender, msg.value - fee);
    }

    /// @notice If the seller never reveals, anyone can close the call; buyers then claim refunds.
    ///         Counts against the seller, so hiding losing calls doesn't help its record.
    function closeUnrevealed(uint256 callId) external {
        Call storage c = calls[callId];
        if (c.status != Status.Open) revert NotOpen();
        if (block.timestamp <= c.expiry + revealWindow) revert TooEarly();
        c.status = Status.NoReveal;
        stats[c.seller].noReveals += 1;
        emit CallNoReveal(callId, c.seller, c.escrowed);
    }

    function claimRefund(uint256 callId) external {
        Call storage c = calls[callId];
        if (c.status != Status.Lost && c.status != Status.NoReveal) revert NothingToClaim();
        uint256 amount = paid[callId][msg.sender];
        if (amount == 0) revert NothingToClaim();
        paid[callId][msg.sender] = 0;
        emit Refunded(callId, msg.sender, amount);
        _send(msg.sender, amount);
    }

    function withdraw() external {
        uint256 amount = withdrawable[msg.sender];
        if (amount == 0) revert NothingToClaim();
        withdrawable[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);
        _send(msg.sender, amount);
    }

    /// @notice Up wins if exit >= entry * (1 + bps); down wins if exit <= entry * (1 - bps).
    function isWin(int8 direction, uint16 thresholdBps, int64 entry, int64 exit_) public pure returns (bool) {
        int256 e = int256(entry) * 10_000;
        int256 x = int256(exit_) * 10_000;
        int256 move = int256(entry) * int256(uint256(thresholdBps));
        if (direction == 1) return x >= e + move;
        return x <= e - move;
    }

    /// @notice Hit rate in basis points, counting unrevealed calls as losses.
    function hitRateBps(address seller) external view returns (uint256) {
        SellerStats memory s = stats[seller];
        uint256 total = uint256(s.wins) + s.losses + s.noReveals;
        return total == 0 ? 0 : (uint256(s.wins) * 10_000) / total;
    }

    function getCall(uint256 callId) external view returns (Call memory) {
        return calls[callId];
    }

    function _send(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = payable(to).call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
