import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { verifyNanobananaSignature } from "@/lib/nanobanana-signature"

const SECRET = "test-webhook-secret"
const BODY = JSON.stringify({ taskId: "t-1", successFlag: 1 })
const sign = (body: string, key = SECRET) =>
  createHmac("sha256", key).update(body, "utf8").digest("hex")

describe("verifyNanobananaSignature", () => {
  it("accepts a valid signature with the sha256= prefix", () => {
    expect(verifyNanobananaSignature(SECRET, BODY, `sha256=${sign(BODY)}`)).toBe(true)
  })

  it("accepts a valid signature without the prefix", () => {
    expect(verifyNanobananaSignature(SECRET, BODY, sign(BODY))).toBe(true)
  })

  it("fails closed when the secret is not configured", () => {
    expect(verifyNanobananaSignature(undefined, BODY, `sha256=${sign(BODY)}`)).toBe(false)
    expect(verifyNanobananaSignature(null, BODY, `sha256=${sign(BODY)}`)).toBe(false)
    expect(verifyNanobananaSignature("   ", BODY, `sha256=${sign(BODY)}`)).toBe(false)
  })

  it("rejects an unsigned request", () => {
    expect(verifyNanobananaSignature(SECRET, BODY, null)).toBe(false)
    expect(verifyNanobananaSignature(SECRET, BODY, "")).toBe(false)
  })

  it("rejects a signature made with a different secret", () => {
    expect(verifyNanobananaSignature(SECRET, BODY, `sha256=${sign(BODY, "other")}`)).toBe(false)
  })

  it("rejects a tampered body", () => {
    const tampered = BODY.replace("t-1", "t-2")
    expect(verifyNanobananaSignature(SECRET, tampered, `sha256=${sign(BODY)}`)).toBe(false)
  })

  it("rejects malformed hex without throwing", () => {
    expect(verifyNanobananaSignature(SECRET, BODY, "sha256=zz")).toBe(false)
    expect(verifyNanobananaSignature(SECRET, BODY, "sha256=" + "a".repeat(63))).toBe(false)
  })
})
