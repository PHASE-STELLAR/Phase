export type Poseidon2 = (inputs: [bigint, bigint]) => bigint
export type Poseidon4 = (inputs: [bigint, bigint, bigint, bigint]) => bigint
export type Sha256 = (input: Uint8Array) => Promise<Uint8Array>

export const BN254_SCALAR_MODULUS = 21888242871839275222246405745257275088548364400416034343698204186575808495617n

function assertFieldElement(value: bigint): void {
  if (value < 0n || value >= BN254_SCALAR_MODULUS) {
    throw new Error("Input is outside the BN254 scalar field.")
  }
}

export function fieldElementToBytes32(value: bigint): string {
  assertFieldElement(value)
  return value.toString(16).padStart(64, "0")
}

export function buildAllowlistPublicInputs(input: Pick<AllowlistWitness, "collectionId" | "root" | "nullifier" | "claimantHash">): string[] {
  return [input.collectionId, input.root, input.nullifier, input.claimantHash].map((value) => {
    assertFieldElement(value)
    return value.toString()
  })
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

function encodeUint256(value: string): Uint8Array {
  const n = BigInt(value)
  if (n < 0n || n >= (1n << 256n)) throw new Error("Groth16 coordinate is outside uint256.")
  const hex = n.toString(16).padStart(64, "0")
  return Uint8Array.from(hex.match(/.{2}/g)!.map((byte) => Number.parseInt(byte, 16)))
}

function concatHex(parts: Uint8Array[]): string {
  return parts.map((part) => Array.from(part, (byte) => byte.toString(16).padStart(2, "0")).join("")).join("")
}

/** Convert snarkjs BN128 proof coordinates to Soroban's uncompressed big-endian G1/G2 bytes. */
export function serializeGroth16Proof(proof: Groth16ProofJson): { a: string; b: string; c: string } {
  if (proof.protocol !== "groth16" || proof.curve !== "bn128") {
    throw new Error("Expected a Groth16 BN128 proof.")
  }
  if (proof.pi_a.length < 2 || proof.pi_c.length < 2 || proof.pi_b.length < 2 ||
      proof.pi_b[0].length < 2 || proof.pi_b[1].length < 2) {
    throw new Error("Groth16 proof is missing curve coordinates.")
  }
  const a = concatHex([encodeUint256(proof.pi_a[0]), encodeUint256(proof.pi_a[1])])
  // snarkjs serializes Fp2 as c0,c1; Soroban's G2 host encoding is c1||c0.
  const b = concatHex([
    encodeUint256(proof.pi_b[0][1]), encodeUint256(proof.pi_b[0][0]),
    encodeUint256(proof.pi_b[1][1]), encodeUint256(proof.pi_b[1][0]),
  ])
  const c = concatHex([encodeUint256(proof.pi_c[0]), encodeUint256(proof.pi_c[1])])
  return { a, b, c }
}

export type Groth16VerificationKeyJson = {
  vk_alpha_1: string[]
  vk_beta_2: string[][]
  vk_gamma_2: string[][]
  vk_delta_2: string[][]
  IC: string[][]
}

function encodeG1(point: string[]): string {
  if (point.length < 2) throw new Error("G1 point is missing coordinates.")
  return concatHex([encodeUint256(point[0]), encodeUint256(point[1])])
}

function encodeG2(point: string[][]): string {
  if (point.length < 2 || point[0].length < 2 || point[1].length < 2) {
    throw new Error("G2 point is missing coordinates.")
  }
  return concatHex([
    encodeUint256(point[0][1]), encodeUint256(point[0][0]),
    encodeUint256(point[1][1]), encodeUint256(point[1][0]),
  ])
}

/** Convert snarkjs verification-key coordinates to Soroban contract BytesN values. */
export function serializeGroth16VerifyingKey(
  key: Groth16VerificationKeyJson,
  publicInputCount: number,
) {
  if (key.IC.length !== publicInputCount + 1) {
    throw new Error(`Verification key must contain ${publicInputCount + 1} IC points.`)
  }
  return {
    alphaG1: encodeG1(key.vk_alpha_1),
    betaG2: encodeG2(key.vk_beta_2),
    gammaG2: encodeG2(key.vk_gamma_2),
    deltaG2: encodeG2(key.vk_delta_2),
    ic: key.IC.map(encodeG1),
  }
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
  for (const value of [input.collectionId, input.root, input.nullifier, input.claimantHash, input.secret, ...input.siblings]) {
    assertFieldElement(value)
  }
  if (input.pathIndices.some((index) => index !== 0 && index !== 1)) {
    throw new Error("Merkle path indices must be binary.")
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
  const winner = input.bids[input.winnerIndex]
  if (!winner || winner.bid !== input.winnerBid || winner.bidderHash !== input.winnerHash) {
    throw new Error("Winner public inputs must match the selected bidder's private bid.")
  }
  for (const bid of input.bids) {
    for (const value of [bid.bid, bid.salt, bid.bidderHash, bid.commitment, bid.collateral]) {
      assertFieldElement(value)
    }
    if (bid.active !== 1 || bid.bid > bid.collateral || bid.collateral > (1n << 64n) - 1n) {
      throw new Error("Each committed bid must be active, 64-bit, and within collateral.")
    }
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

export function buildAuctionPublicInputs(input: Parameters<typeof buildAuctionWitness>[0]): string[] {
  const witness = buildAuctionWitness(input)
  return [
    witness.auctionId as string,
    witness.bidCount as string,
    witness.winnerIndex as string,
    witness.winnerBid as string,
    witness.winnerHash as string,
    ...(witness.commitments as string[]),
    ...(witness.collateral as string[]),
    ...(witness.active as string[]),
  ]
}

export function assertPublicSignalsMatch(expected: string[], actual: string[]): void {
  if (expected.length !== actual.length || expected.some((value, index) => value !== actual[index])) {
    throw new Error("Groth16 public signals do not match the on-chain public input layout.")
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
