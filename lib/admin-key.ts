import { timingSafeEqual } from "node:crypto"
import type { NextRequest } from "next/server"
import { incSecurityCounter } from "@/lib/security-counters"

export type AdminAuthScheme = "x-admin-key" | "bearer"
export type AdminAuthorization = {
  status: "ok" | "unconfigured" | "denied"
  operatorId: string | null
  authScheme: AdminAuthScheme | null
}

function matchesSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8")
  const b = Buffer.from(expected, "utf8")
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Shared, fail-closed operator authorization for both supported admin secrets. */
export function authorizeAdminRequest(request: NextRequest): AdminAuthorization {
  const phaseKey = process.env.PHASE_ADMIN_KEY?.trim() ?? ""
  const apiToken = process.env.ADMIN_API_TOKEN?.trim() ?? ""
  if (!phaseKey && !apiToken) {
    incSecurityCounter("admin_unauthorized_access")
    return { status: "unconfigured", operatorId: null, authScheme: null }
  }

  const headerKey = request.headers.get("x-admin-key")?.trim() ?? ""
  const authorization = request.headers.get("authorization") ?? ""
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : ""
  const keyOk = Boolean(phaseKey && headerKey && matchesSecret(headerKey, phaseKey))
  const bearerOk = Boolean(apiToken && bearer && matchesSecret(bearer, apiToken))
  if (!keyOk && !bearerOk) {
    incSecurityCounter("admin_unauthorized_access")
    return { status: "denied", operatorId: null, authScheme: null }
  }

  return {
    status: "ok",
    operatorId: request.headers.get("x-operator-id")?.trim() || null,
    authScheme: keyOk ? "x-admin-key" : "bearer",
  }
}

export function adminAuthorizationFailure(request: NextRequest): { status: 401 | 503; error: string } | null {
  const authorization = authorizeAdminRequest(request)
  if (authorization.status === "ok") return null
  return authorization.status === "unconfigured"
    ? { status: 503, error: "Admin authorization is not configured." }
    : { status: 401, error: "Unauthorized." }
}

export function checkAdminKey(request: NextRequest): "ok" | "unconfigured" | "denied" {
  return authorizeAdminRequest(request).status
}
