export type Poseidon2 = (inputs: [bigint, bigint]) => bigint
export type Poseidon4 = (inputs: [bigint, bigint, bigint, bigint]) => bigint
export type Sha256 = (input: Uint8Array) => Promise<Uint8Array>

export const BN254_SCALAR_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n

function assertFieldElement(value: bigint): void {
  if (value < 0n || value >= BN254_SCALAR_MODULUS) {
    throw new Error("Input is outside the BN254 scalar field.")
  }
}

export async function addressHashToField(strkey: string, sha256: Sha256): Promise<bigint> {
  const digest = await sha256(new TextEncoder().encode(strkey))
  if (digest.length !== 32) throw new Error("SHA-256 must return 32 bytes.")
  const normalized = new Uint8Array(32)
  normalized.set(digest.slice(1), 1)
  return BigInt(`0x${Array.from(normalized, (b) => b.toString(16).padStart(2, "0")).join("")}`)
}

export function privateAllowlistNullifier(
  poseidon2: Poseidon2,
  secret: bigint,
  collectionId: bigint,
): bigint {
  assertFieldElement(secret)
  assertFieldElement(collectionId)
  return poseidon2([secret, collectionId])
}

export function sealedBidCommitment(
  poseidon4: Poseidon4,
  bid: bigint,
  salt: bigint,
  bidderHash: bigint,
  auctionId: bigint,
): bigint {
  assertFieldElement(bid)
  assertFieldElement(salt)
  assertFieldElement(bidderHash)
  assertFieldElement(auctionId)
  return poseidon4([bid, salt, bidderHash, auctionId])
}

export type Groth16ProofJson = {
  pi_a: string[]
  pi_b: string[][]
  pi_c: string[]
  protocol: "groth16"
  curve: "bn128"
}

export interface BrowserGroth16Prover {
  fullProve(
    input: Record<string, string | string[] | string[][]>,
    wasmUrl: string,
    provingKeyUrl: string,
  ): Promise<{ proof: Groth16ProofJson; publicSignals: string[] }>
}

export type AllowlistWitness = {
  collectionId: bigint
  root: bigint
  nullifier: bigint
  claimantHash: bigint
  secret: bigint
  siblings: bigint[]
  pathIndices: number[]
}

export type AuctionBidWitness = {
  bid: bigint
  salt: bigint
  bidderHash: bigint
  commitment: bigint
  collateral: bigint
  active: 0 | 1
}

export function buildAllowlistWitness(input: AllowlistWitness): Record<string, string | string[]> {
  if (input.siblings.length !== 20 || input.pathIndices.length !== 20) {
    throw new Error("Allowlist witness must contain exactly 20 Merkle levels.")
  }
  return {
    collectionId: input.collectionId.toString(),
    root: input.root.toString(),
    nullifier: input.nullifier.toString(),
    claimantHash: input.claimantHash.toString(),
    secret: input.secret.toString(),
    siblings: input.siblings.map(String),
    pathIndices: input.pathIndices.map(String),
  }
}

export async function provePrivateAllowlist(
  prover: BrowserGroth16Prover,
  witness: AllowlistWitness,
  circuitWasmUrl: string,
  provingKeyUrl: string,
) {
  return prover.fullProve(
    buildAllowlistWitness(witness),
    circuitWasmUrl,
    provingKeyUrl,
  )
}

export function buildAuctionWitness(input: {
  auctionId: bigint
  winnerIndex: number
  winnerBid: bigint
  winnerHash: bigint
  bids: AuctionBidWitness[]
}): Record<string, string | string[]> {
  assertFieldElement(input.auctionId)
  assertFieldElement(input.winnerBid)
  assertFieldElement(input.winnerHash)
  if (input.bids.length < 1 || input.bids.length > 16) {
    throw new Error("Auction witness must contain between 1 and 16 bids.")
  }
  if (!Number.isInteger(input.winnerIndex) || input.winnerIndex < 0 || input.winnerIndex >= input.bids.length) {
    throw new Error("Winner index is outside the committed bid set.")
  }
  const padded = [...input.bids]
  while (padded.length < 16) {
    padded.push({ bid: 0n, salt: 0n, bidderHash: 0n, commitment: 0n, collateral: 0n, active: 0 })
  }
  return {
    auctionId: input.auctionId.toString(),
    bidCount: input.bids.length.toString(),
    winnerIndex: input.winnerIndex.toString(),
    winnerBid: input.winnerBid.toString(),
    winnerHash: input.winnerHash.toString(),
    bids: padded.map((bid) => bid.bid.toString()),
    salts: padded.map((bid) => bid.salt.toString()),
    bidderHashes: padded.map((bid) => bid.bidderHash.toString()),
    commitments: padded.map((bid) => bid.commitment.toString()),
    collateral: padded.map((bid) => bid.collateral.toString()),
    active: padded.map((bid) => bid.active.toString()),
  }
}

export async function proveSealedAuction(
  prover: BrowserGroth16Prover,
  witness: Parameters<typeof buildAuctionWitness>[0],
  circuitWasmUrl: string,
  provingKeyUrl: string,
) {
  return prover.fullProve(
    buildAuctionWitness(witness),
    circuitWasmUrl,
    provingKeyUrl,
  )
}
