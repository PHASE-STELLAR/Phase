import { describe, expect, it } from "vitest"
import {
  matchAcceptedVersion,
  planPromotion,
  planRetirement,
  readVersionedSecrets,
  signingSecret,
} from "@/lib/secret-lifecycle/versioned-secrets"

const env = {
  CRON_SECRET_V1: "old-value",
  CRON_SECRET_V2: "new-value",
  CRON_SECRET_V10: "later",
  OTHER_V1: "unrelated",
  CRON_SECRET_V3: "",
}

describe("readVersionedSecrets", () => {
  it("reads only the named secret, sorted by version, skipping empty values", () => {
    expect(readVersionedSecrets("CRON_SECRET", env)).toEqual([
      { version: 1, value: "old-value" },
      { version: 2, value: "new-value" },
      { version: 10, value: "later" },
    ])
  })
})

describe("dual-active rotation", () => {
  const versions = readVersionedSecrets("CRON_SECRET", env)

  it("signs with the active version", () => {
    expect(signingSecret(versions, { active: 2, accepted: [1, 2] }).value).toBe("new-value")
  })

  it("accepts both old and new values while both are accepted", () => {
    const state = { active: 2, accepted: [1, 2] }
    expect(matchAcceptedVersion("old-value", versions, state)).toBe(1)
    expect(matchAcceptedVersion("new-value", versions, state)).toBe(2)
  })

  it("stops accepting a retired version", () => {
    const state = planRetirement({ active: 2, accepted: [1, 2] }, 1)
    expect(matchAcceptedVersion("old-value", versions, state)).toBeNull()
  })

  it("refuses to retire the active version", () => {
    expect(() => planRetirement({ active: 2, accepted: [1, 2] }, 2)).toThrow(/active/)
  })

  it("refuses to retire the last accepted version", () => {
    expect(() => planRetirement({ active: 2, accepted: [2] }, 2)).toThrow()
  })

  it("promotion keeps the previous active accepted for overlap", () => {
    expect(planPromotion({ active: 1, accepted: [1] }, 2)).toEqual({ active: 2, accepted: [1, 2] })
  })
})
