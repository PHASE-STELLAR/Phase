pragma circom 2.1.6;

include "circomlib/circuits/poseidon.circom";

template PrivateAllowlist(depth) {
    signal input collectionId;
    signal input root;
    signal input claimantHash;
    signal input secret;
    signal input siblings[depth];
    signal input pathIndices[depth];
    signal output nullifier;

    component leaf = Poseidon(2);
    leaf.inputs[0] <== secret;
    leaf.inputs[1] <== claimantHash;

    component nullifierHash = Poseidon(2);
    nullifierHash.inputs[0] <== secret;
    nullifierHash.inputs[1] <== collectionId;
    nullifier <== nullifierHash.out;

    signal nodes[depth + 1];
    signal left[depth];
    signal right[depth];
    nodes[0] <== leaf.out;

    component levelHash[depth];
    for (var i = 0; i < depth; i++) {
        pathIndices[i] * (pathIndices[i] - 1) === 0;
        left[i] <== nodes[i] + pathIndices[i] * (siblings[i] - nodes[i]);
        right[i] <== siblings[i] + pathIndices[i] * (nodes[i] - siblings[i]);
        levelHash[i] = Poseidon(2);
        levelHash[i].inputs[0] <== left[i];
        levelHash[i].inputs[1] <== right[i];
        nodes[i + 1] <== levelHash[i].out;
    }
    nodes[depth] === root;
}

component main {public [collectionId, root, nullifier, claimantHash]} = PrivateAllowlist(20);
