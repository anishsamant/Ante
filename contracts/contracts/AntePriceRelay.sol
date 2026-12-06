// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@pythnetwork/pyth-sdk-solidity/IPyth.sol";
import "@pythnetwork/pyth-sdk-solidity/PythStructs.sol";

/// @title AntePriceRelay - signed price relay with Pyth's interface
/// @notice Pyth's Hedera contract was not upgraded on Aug 26, 2026, so Hedera has no
///         contract that can verify Pyth's signed updates. This contract accepts prices that a
///         relay key signed (prices the relay fetched from Pyth's API) and exposes the subset of
///         Pyth's IPyth interface that CallMarket uses. On chains where Pyth is live,
///         CallMarket points at Pyth directly instead.
/// @dev Update format: abi.encode(bytes32 id, int64 price, uint64 conf, int32 expo, uint64 publishTime, bytes signature)
///      signed over keccak256(abi.encode(address(this), block.chainid, id, price, conf, expo, publishTime))
///      with the Ethereum signed-message prefix (what ethers' signMessage produces).
contract AntePriceRelay {
    address public immutable signer;
    uint256 public immutable validTimePeriod;

    mapping(bytes32 => PythStructs.Price) private latest;

    event PriceFeedUpdate(bytes32 indexed id, uint64 publishTime, int64 price, uint64 conf);

    error InvalidSignature();
    error PriceFeedNotFound();
    error StalePrice();
    error PriceFeedNotFoundWithinRange();

    constructor(address signer_, uint256 validTimePeriod_) {
        require(signer_ != address(0), "signer");
        signer = signer_;
        validTimePeriod = validTimePeriod_;
    }

    /// @notice The relay charges no fee.
    function getUpdateFee(bytes[] calldata) external pure returns (uint256) {
        return 0;
    }

    function digest(bytes32 id, int64 price, uint64 conf, int32 expo, uint64 publishTime)
        public
        view
        returns (bytes32)
    {
        bytes32 h = keccak256(abi.encode(address(this), block.chainid, id, price, conf, expo, publishTime));
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
    }

    function updatePriceFeeds(bytes[] calldata updateData) external payable {
        for (uint256 i = 0; i < updateData.length; i++) {
            PythStructs.PriceFeed memory f = _verify(updateData[i]);
            if (f.price.publishTime > latest[f.id].publishTime) {
                latest[f.id] = f.price;
                emit PriceFeedUpdate(f.id, uint64(f.price.publishTime), f.price.price, f.price.conf);
            }
        }
    }

    function getPriceNoOlderThan(bytes32 id, uint256 age) external view returns (PythStructs.Price memory p) {
        p = latest[id];
        if (p.publishTime == 0) revert PriceFeedNotFound();
        if (block.timestamp > p.publishTime && block.timestamp - p.publishTime > age) revert StalePrice();
    }

    function getPriceUnsafe(bytes32 id) external view returns (PythStructs.Price memory p) {
        p = latest[id];
        if (p.publishTime == 0) revert PriceFeedNotFound();
    }

    /// @notice Verify updates and return the requested feeds, each published within [minPublishTime, maxPublishTime].
    function parsePriceFeedUpdates(
        bytes[] calldata updateData,
        bytes32[] calldata priceIds,
        uint64 minPublishTime,
        uint64 maxPublishTime
    ) external payable returns (PythStructs.PriceFeed[] memory feeds) {
        feeds = new PythStructs.PriceFeed[](priceIds.length);
        for (uint256 i = 0; i < priceIds.length; i++) {
            bool found;
            for (uint256 j = 0; j < updateData.length; j++) {
                PythStructs.PriceFeed memory f = _verify(updateData[j]);
                if (
                    f.id == priceIds[i] && f.price.publishTime >= minPublishTime
                        && f.price.publishTime <= maxPublishTime
                ) {
                    feeds[i] = f;
                    found = true;
                    break;
                }
            }
            if (!found) revert PriceFeedNotFoundWithinRange();
        }
    }

    function _verify(bytes calldata data) internal view returns (PythStructs.PriceFeed memory f) {
        (bytes32 id, int64 price, uint64 conf, int32 expo, uint64 publishTime, bytes memory sig) =
            abi.decode(data, (bytes32, int64, uint64, int32, uint64, bytes));
        if (_recover(digest(id, price, conf, expo, publishTime), sig) != signer) revert InvalidSignature();
        f.id = id;
        f.price = PythStructs.Price({price: price, conf: conf, expo: expo, publishTime: publishTime});
        f.emaPrice = f.price;
    }

    function _recover(bytes32 h, bytes memory sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 32))
            s := mload(add(sig, 64))
            v := byte(0, mload(add(sig, 96)))
        }
        // Reject malleable signatures (upper-half s), as OpenZeppelin's ECDSA does.
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        return ecrecover(h, v, r, s);
    }
}
