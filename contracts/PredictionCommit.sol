// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice Daily prediction commitments for the x402 Weather Agent.
/// One commit per sender per day, enforced onchain: the first hash for a
/// day wins and can never be replaced, so a prediction cannot be edited
/// after markets resolve. Anyone can read commits() and recompute the
/// hash from the public snapshot file (see /verify on the agent).
contract PredictionCommit {
    event Committed(address indexed sender, string day, bytes32 snapshotHash);

    mapping(address => mapping(bytes32 => bytes32)) private _commits;

    function commit(string calldata day, bytes32 snapshotHash) external {
        require(snapshotHash != bytes32(0), "zero hash");
        bytes32 key = keccak256(bytes(day));
        require(_commits[msg.sender][key] == bytes32(0), "already committed");
        _commits[msg.sender][key] = snapshotHash;
        emit Committed(msg.sender, day, snapshotHash);
    }

    function commits(address sender, string calldata day) external view returns (bytes32) {
        return _commits[sender][keccak256(bytes(day))];
    }
}
