// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev Disposable EIP-7702 delegate. An EOA delegating here answers ERC-1271 for signatures made by its own key,
/// unless it has switched rejection on. Storage lives in the delegating account. Never use for value.
contract Test7702Delegate {
    bool public reject;
    receive() external payable {}
    function setReject(bool value) external { require(msg.sender == address(this), "SELF"); reject = value; }
    function isValidSignature(bytes32 digest, bytes calldata signature) external view returns (bytes4) {
        if (reject) return 0xffffffff;
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        return err == ECDSA.RecoverError.NoError && recovered == address(this) ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}
