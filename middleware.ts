import { NextRequest, NextResponse } from "next/server"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { legalGuardMiddleware } from "@/lib/legal-middleware-guard"
import { BoundedBodyError, readBoundedBody } from "@/lib/bounded-body"
import { buildContentSecurityPolicy } from "@/lib/csp-policy"
import { CORRELATION_HEADER, REQUEST_ID_HEADER, resolveCorrelationId } from "@/lib/edge-request-context"

const MAX_API_WRITE_BODY_BYTES = 1024 * 1024
const API_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])

function getPhaseEnvironment(): string {
  if (typeof process === "undefined" || !process.env) return "production"
  const env = process.env.NEXT_PUBLIC_PHASE_ENV ?? process.env.NODE_ENV ?? "production"
  return env
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  if (
    isFeatureEnabled("phase-264") &&
    request.nextUrl.pathname.startsWith("/api/") &&
    API_WRITE_METHODS.has(request.method) &&
    request.body
  ) {
    const declaredLength = Number(request.headers.get("content-length"))
    if (Number.isFinite(declaredLength) && declaredLength > MAX_API_WRITE_BODY_BYTES) {
      return NextResponse.json(
        { error: "Request body exceeds the allowed size", code: "BODY_TOO_LARGE" },
        { status: 413, headers: { "Cache-Control": "no-store" } },
      )
    }

    try {
      await readBoundedBody(request.clone(), MAX_API_WRITE_BODY_BYTES, 10_000)
    } catch (error) {
      if (error instanceof BoundedBodyError) {
        return NextResponse.json(
          { error: error.message, code: error.code },
          {
            status: error.code === "BODY_TOO_LARGE" ? 413 : error.code === "BODY_READ_TIMEOUT" ? 408 : 400,
            headers: { "Cache-Control": "no-store" },
          },
        )
      }
      throw error
    }
  }

  // phase-293 (spike 519): every API request carries a validated correlation
  // id. The handler sees the same value (request header) the caller gets back
  // (response header); an unacceptable incoming value is replaced, not echoed.
  const correlation =
    isFeatureEnabled("phase-293") && request.nextUrl.pathname.startsWith("/api/")
      ? resolveCorrelationId(request.headers)
      : null
  let response: NextResponse
  if (correlation) {
    const forwarded = new Headers(request.headers)
    forwarded.set(CORRELATION_HEADER, correlation.id)
    forwarded.delete(REQUEST_ID_HEADER)
    response = NextResponse.next({ request: { headers: forwarded } })
    response.headers.set(CORRELATION_HEADER, correlation.id)
  } else {
    response = NextResponse.next()
  }
  if ((isFeatureEnabled("phase-248") || isFeatureEnabled("phase-175")) && request.nextUrl.pathname.startsWith("/link/")) {
    const parts = request.nextUrl.pathname.split("/").filter(Boolean)
    const target = parts[1] === "collection" ? "/chamber" : parts[1] === "quest" ? "/forge" : "/dashboard"
    const rewritten = request.nextUrl.clone()
    rewritten.pathname = target
    rewritten.search = ""
    rewritten.searchParams.set("phase_link", request.nextUrl.pathname + request.nextUrl.search)
    if (parts[1] === "collection" && /^[1-9]\d*$/.test(parts[2] ?? "")) {
      rewritten.searchParams.set("collection", parts[2])
      const ref = request.nextUrl.searchParams.get("ref")
      const recipient = request.nextUrl.searchParams.get("recipient")
      if (ref) rewritten.searchParams.set("ref", ref)
      if (recipient) rewritten.searchParams.set("recipient", recipient)
    }
    response = NextResponse.rewrite(rewritten)
    response.headers.set("Cache-Control", "private, no-store")
  }
  const csp = buildContentSecurityPolicy(getPhaseEnvironment())

  response.headers.set("Content-Security-Policy", csp)
  response.headers.set("X-Content-Type-Options", "nosniff")
  response.headers.set("X-Frame-Options", "DENY")

  // Issue #730: Apply centralized legal consent guard to protected routes
  if (isFeatureEnabled("phase-272" as any) && request.nextUrl.pathname.startsWith("/api/")) {
    const wallet = request.headers.get("x-wallet-address") ?? null
    const locale = request.nextUrl.locale ?? "en"
    const guardResult = await legalGuardMiddleware(request.nextUrl.pathname, wallet, locale)
    if (!guardResult.ok) {
      return guardResult.response
    }
  }

  return response
}

export const config = {
  matcher: "/((?!_next/static|_next/image|favicon.ico).*)",
}
