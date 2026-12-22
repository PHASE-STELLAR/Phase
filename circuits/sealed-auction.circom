pragma circom 2.1.6;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/comparators.circom";
include "circomlib/circuits/bitify.circom";

template SealedAuction(n) {
    signal input auctionId;
    signal input bidCount;
    signal input winnerIndex;
    signal input winnerBid;
    signal input winnerHash;
    signal input commitments[n];
    signal input collateral[n];
    signal input active[n];

    signal input bids[n];
    signal input salts[n];
    signal input bidderHashes[n];

    component winnerIndexBits = Num2Bits(5);
    winnerIndexBits.in <== winnerIndex;
    component winnerBidBits = Num2Bits(64);
    winnerBidBits.in <== winnerBid;

    signal winnerSelections[n];
    signal activePrefix[n + 1];
    signal winnerPrefix[n + 1];
    activePrefix[0] <== 0;
    winnerPrefix[0] <== 0;
    component commitmentHash[n];
    component collateralRange[n];
    component winnerRange[n];
    component selected[n];

    for (var i = 0; i < n; i++) {
        active[i] * (active[i] - 1) === 0;
        component bidBits = Num2Bits(64);
        bidBits.in <== bids[i];
        component collateralBits = Num2Bits(64);
        collateralBits.in <== collateral[i];

        commitmentHash[i] = Poseidon(4);
        commitmentHash[i].inputs[0] <== bids[i];
        commitmentHash[i].inputs[1] <== salts[i];
        commitmentHash[i].inputs[2] <== bidderHashes[i];
        commitmentHash[i].inputs[3] <== auctionId;

        active[i] * (commitmentHash[i].out - commitments[i]) === 0;
        (1 - active[i]) * commitments[i] === 0;
        (1 - active[i]) * collateral[i] === 0;

        collateralRange[i] = LessEqThan(64);
        collateralRange[i].in[0] <== bids[i];
        collateralRange[i].in[1] <== collateral[i];
        active[i] * (1 - collateralRange[i].out) === 0;

        winnerRange[i] = LessEqThan(64);
        winnerRange[i].in[0] <== bids[i];
        winnerRange[i].in[1] <== winnerBid;
        active[i] * (1 - winnerRange[i].out) === 0;

        selected[i] = IsEqual();
        selected[i].in[0] <== winnerIndex;
        selected[i].in[1] <== i;
        winnerSelections[i] <== selected[i].out;
        selected[i].out * (1 - active[i]) === 0;
        selected[i].out * (bids[i] - winnerBid) === 0;
        selected[i].out * (bidderHashes[i] - winnerHash) === 0;
        activePrefix[i + 1] <== activePrefix[i] + active[i];
        winnerPrefix[i + 1] <== winnerPrefix[i] + winnerSelections[i];
    }

    activePrefix[n] === bidCount;
    winnerPrefix[n] === 1;
}

component main {public [auctionId, bidCount, winnerIndex, winnerBid, winnerHash, commitments, collateral, active]} = SealedAuction(16);
