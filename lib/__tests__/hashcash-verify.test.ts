import { describe, expect, it } from "vitest"
import {
  HashcashReplayGuard,
  issueSignedHashcashChallenge,
  leadingZeroBits,
  solveHashcashChallenge,
  verifyHashcashProof,
  verifySignedHashcashChallenge,
} from "@/lib/faucet-turnstile"

const SECRET = "test-secret"

describe("leadingZeroBits", () => {
  it("counts bits across bytes", () => {
    expect(leadingZeroBits(new Uint8Array([0x00, 0x0f]))).toBe(12)
    expect(leadingZeroBits(new Uint8Array([0x80]))).toBe(0)
    expect(leadingZeroBits(new Uint8Array([0x00, 0x00]))).toBe(16)
  })
})

describe("verifyHashcashProof", () => {
  it("rejects a large counter that was never hashed (the former defect)", async () => {
    const { challenge } = await issueSignedHashcashChallenge(SECRET, 20)
    const forged = `${challenge.token}:${challenge.nonce}:${Math.pow(2, 20)}`
    expect(await verifyHashcashProof(forged, challenge)).toBe(false)
  })

  it("accepts a solved proof at low difficulty", async () => {
    const { challenge } = await issueSignedHashcashChallenge(SECRET, 8)
    const proof = await solveHashcashChallenge(challenge, 20000)
    expect(await verifyHashcashProof(proof, challenge)).toBe(true)
  })

  it("rejects a proof for another token", async () => {
    const { challenge } = await issueSignedHashcashChallenge(SECRET, 8)
    const proof = await solveHashcashChallenge(challenge, 20000)
    expect(await verifyHashcashProof(proof.replace(challenge.token, "x".repeat(40)), challenge)).toBe(false)
  })
})

describe("signed challenges", () => {
  it("accepts its own MAC and rejects a changed difficulty", async () => {
    const signed = await issueSignedHashcashChallenge(SECRET, 20)
    expect(await verifySignedHashcashChallenge(signed, SECRET)).toBe(true)
    const easier = { ...signed, challenge: { ...signed.challenge, difficulty: 1 } }
    expect(await verifySignedHashcashChallenge(easier, SECRET)).toBe(false)
  })

  it("rejects a MAC from another secret", async () => {
    const signed = await issueSignedHashcashChallenge("other", 20)
    expect(await verifySignedHashcashChallenge(signed, SECRET)).toBe(false)
  })
})

describe("HashcashReplayGuard", () => {
  it("accepts a token once within the TTL", () => {
    let now = 0
    const guard = new HashcashReplayGuard(1000, () => now)
    expect(guard.consume("t")).toBe(true)
    expect(guard.consume("t")).toBe(false)
  })

  it("accepts again after the TTL", () => {
    let now = 0
    const guard = new HashcashReplayGuard(1000, () => now)
    guard.consume("t")
    now = 1001
    expect(guard.consume("t")).toBe(true)
  })
})
