import { describe, expect, it } from "vitest";
import {
  addressHashToField,
  buildAllowlistWitness,
  buildAuctionWitness,
  privateAllowlistNullifier,
  sealedBidCommitment,
  serializeGroth16Proof,
} from "@/lib/zk/prover";

describe("ZK prover helpers", () => {
  it("normalizes the SHA-256 wallet hash into a 248-bit BN254 field value", async () => {
    const digest = Uint8Array.from({ length: 32 }, (_, i) => i);
    const value = await addressHashToField("GTEST", async () => digest);
    expect(value).toBe(BigInt("0x000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"));
  });

  it("uses the circuit's Poseidon input order for nullifiers and bid commitments", () => {
    expect(privateAllowlistNullifier((values) => values[0] + values[1], 5n, 7n)).toBe(12n);
    expect(sealedBidCommitment((values) => values.reduce((sum, value) => sum + value, 0n), 2n, 3n, 5n, 7n)).toBe(17n);
    expect(() => sealedBidCommitment(() => 0n, -1n, 0n, 0n, 0n)).toThrow();
  });


  it("serializes snarkjs BN128 proof points into Soroban G1/G2 byte order", () => {
    const encoded = serializeGroth16Proof({
      protocol: "groth16",
      curve: "bn128",
      pi_a: ["1", "2", "1"],
      pi_b: [["3", "4"], ["5", "6"], ["1", "0"]],
      pi_c: ["7", "8", "1"],
    });
    expect(encoded.a).toBe("0".repeat(63) + "1" + "0".repeat(63) + "2");
    expect(encoded.b).toBe(
      "0".repeat(63) + "4" + "0".repeat(63) + "3" +
      "0".repeat(63) + "6" + "0".repeat(63) + "5",
    );
    expect(encoded.c).toBe("0".repeat(63) + "7" + "0".repeat(63) + "8");
  });

  it("builds fixed-depth allowlist and 16-slot auction witnesses", () => {
    const allowlist = buildAllowlistWitness({
      collectionId: 1n,
      root: 2n,
      nullifier: 3n,
      claimantHash: 4n,
      secret: 5n,
      siblings: Array(20).fill(6n),
      pathIndices: Array(20).fill(0),
    });
    expect((allowlist.siblings as string[])).toHaveLength(20);
    expect(allowlist.nullifier).toBe("3");

    const auction = buildAuctionWitness({
      auctionId: 1n,
      winnerIndex: 0,
      winnerBid: 9n,
      winnerHash: 10n,
      bids: [{ bid: 9n, salt: 11n, bidderHash: 10n, commitment: 12n, collateral: 20n, active: 1 }],
    });
    expect((auction.commitments as string[])).toHaveLength(16);
    expect((auction.active as string[])[0]).toBe("1");
    expect((auction.active as string[])[1]).toBe("0");
  });
});
