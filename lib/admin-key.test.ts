import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { adminAuthorizationFailure, authorizeAdminRequest, checkAdminKey } from "@/lib/admin-key"

afterEach(() => {
  vi.unstubAllEnvs()
})

function request(headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/admin/test", { headers })
}

describe("authorizeAdminRequest", () => {
  it("fails closed when neither admin secret is configured", () => {
    vi.stubEnv("PHASE_ADMIN_KEY", "")
    vi.stubEnv("ADMIN_API_TOKEN", "")
    expect(authorizeAdminRequest(request()).status).toBe("unconfigured")
  })

  it("accepts the configured x-admin-key using the legacy header", () => {
    vi.stubEnv("PHASE_ADMIN_KEY", "phase-secret")
    vi.stubEnv("ADMIN_API_TOKEN", "")
    expect(authorizeAdminRequest(request({ "x-admin-key": "phase-secret" })).status).toBe("ok")
  })

  it("accepts the configured ADMIN_API_TOKEN as a bearer token", () => {
    vi.stubEnv("PHASE_ADMIN_KEY", "")
    vi.stubEnv("ADMIN_API_TOKEN", "api-secret")
    expect(authorizeAdminRequest(request({ authorization: "Bearer api-secret" }))).toMatchObject({
      status: "ok",
      authScheme: "bearer",
    })
  })

  it("rejects wrong, missing, and malformed credentials", () => {
    vi.stubEnv("PHASE_ADMIN_KEY", "phase-secret")
    vi.stubEnv("ADMIN_API_TOKEN", "api-secret")
    expect(authorizeAdminRequest(request()).status).toBe("denied")
    expect(authorizeAdminRequest(request({ "x-admin-key": "wrong" })).status).toBe("denied")
    expect(authorizeAdminRequest(request({ authorization: "Basic api-secret" })).status).toBe("denied")
  })

  it("maps missing configuration to 503 and invalid credentials to 401", () => {
    vi.stubEnv("PHASE_ADMIN_KEY", "")
    vi.stubEnv("ADMIN_API_TOKEN", "")
    expect(adminAuthorizationFailure(request())).toMatchObject({ status: 503 })

    vi.stubEnv("PHASE_ADMIN_KEY", "phase-secret")
    expect(adminAuthorizationFailure(request({ "x-admin-key": "wrong" }))).toMatchObject({
      status: 401,
      error: "Unauthorized.",
    })
  })

  it("returns operator identity and preserves the legacy status helper", () => {
    vi.stubEnv("PHASE_ADMIN_KEY", "phase-secret")
    vi.stubEnv("ADMIN_API_TOKEN", "")
    expect(authorizeAdminRequest(request({
      "x-admin-key": "phase-secret",
      "x-operator-id": "ops-1",
    }))).toMatchObject({ status: "ok", operatorId: "ops-1", authScheme: "x-admin-key" })
    expect(checkAdminKey(request({ "x-admin-key": "phase-secret" }))).toBe("ok")
  })
})
