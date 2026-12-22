import { describe, expect, it } from "vitest"
import { Keypair } from "@stellar/stellar-sdk"
import { canonicalApprovalMessage, verifyThreshold } from "@/lib/admin-multisig"

const action = { id: "rotate-faucet", payload: "amount=10" }
const nonce = "n-1"
const expiresAt = 2000
const signers = [Keypair.random(), Keypair.random(), Keypair.random()]
const policy = { signers: signers.map((k) => k.publicKey()), threshold: 2 }

function approve(kp: Keypair, act = action, n = nonce, exp = expiresAt) {
  return {
    signer: kp.publicKey(),
    signature: kp.sign(Buffer.from(canonicalApprovalMessage(act, n, exp), "utf8")).toString("base64"),
  }
}

const base = { action, nonce, expiresAt, now: 1000, policy, consumedNonces: new Set<string>() }

describe("verifyThreshold", () => {
  it("passes with m valid approvals", () => {
    const r = verifyThreshold({ ...base, approvals: [approve(signers[0]), approve(signers[1])] })
    expect(r).toEqual({ ok: true })
  })

  it("fails below the threshold", () => {
    const r = verifyThreshold({ ...base, approvals: [approve(signers[0])] })
    expect(r.ok).toBe(false)
  })

  it("counts a signer once even if it signs twice", () => {
    const r = verifyThreshold({ ...base, approvals: [approve(signers[0]), approve(signers[0])] })
    expect(r.ok).toBe(false)
  })

  it("ignores signers outside the policy", () => {
    const outsider = Keypair.random()
    const r = verifyThreshold({ ...base, approvals: [approve(signers[0]), approve(outsider)] })
    expect(r.ok).toBe(false)
  })

  it("rejects an approval signed for a different action", () => {
    const other = { id: "drain", payload: "amount=9999" }
    const r = verifyThreshold({
      ...base,
      approvals: [approve(signers[0], other), approve(signers[1], other)],
    })
    expect(r.ok).toBe(false)
  })

  it("rejects an expired approval", () => {
    const r = verifyThreshold({ ...base, now: 3000, approvals: [approve(signers[0]), approve(signers[1])] })
    expect(r).toEqual({ ok: false, reason: "expired" })
  })

  it("rejects a replayed nonce", () => {
    const r = verifyThreshold({
      ...base,
      consumedNonces: new Set([nonce]),
      approvals: [approve(signers[0]), approve(signers[1])],
    })
    expect(r).toEqual({ ok: false, reason: "replayed" })
  })
})
