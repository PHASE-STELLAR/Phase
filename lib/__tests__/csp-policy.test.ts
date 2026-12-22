import { describe, expect, it } from "vitest"
import { buildContentSecurityPolicy } from "@/lib/csp-policy"

describe("buildContentSecurityPolicy", () => {
  it("does not allow unsafe-eval in production", () => {
    expect(buildContentSecurityPolicy("production")).not.toMatch(/unsafe-eval/)
  })

  it("allows unsafe-eval only in development", () => {
    expect(buildContentSecurityPolicy("development")).toMatch(/script-src[^;]*'unsafe-eval'/)
  })

  it("keeps frame and base restrictions in every environment", () => {
    for (const env of ["production", "development", "staging"]) {
      const csp = buildContentSecurityPolicy(env)
      expect(csp).toContain("frame-ancestors 'none'")
      expect(csp).toContain("base-uri 'self'")
    }
  })
})
