/**
 * Spike 519 / issue #384 — zero-trust API observability and edge hardening.
 *
 * Run: npx vitest run tests/api-observability-edge.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import {
  classifyApiOutcome,
  resolveCorrelationId,
  retryAfterHeaderValue,
  sanitizeCorrelationId,
} from "@/lib/edge-request-context"
import { createApiRequestContext } from "@/lib/api-observability"
import { getSecurityCounter, resetSecurityCounters } from "@/lib/security-counters"
import { HORIZON_MAX_BACKOFF_MS, withHorizonBackoff } from "@/lib/horizon-bulkhead"

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe("correlation id validation (spike 519)", () => {
  it("accepts id-shaped values", () => {
    expect(sanitizeCorrelationId("4f0c1b2e-9a7d-4c11-8f00-1234567890ab")).toBe("4f0c1b2e-9a7d-4c11-8f00-1234567890ab")
    expect(sanitizeCorrelationId("  req_01HZX.trace:7  ")).toBe("req_01HZX.trace:7")
  })

  it("rejects free text, oversize values, identities and injection attempts", () => {
    for (const bad of [
      "short",
      "x".repeat(129),
      "hello world, this is my email jane@example.com",
      "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H",
      "0x52908400098527886E0F7030069857D2E4169EE7",
      "abc\r\nSet-Cookie: x=1",
      "<script>alert(1)</script>",
      "-leading-dash-id",
    ]) {
      expect(sanitizeCorrelationId(bad), bad).toBeNull()
    }
    expect(sanitizeCorrelationId(null)).toBeNull()
  })

  it("falls back from x-correlation-id to x-request-id, then to a new UUID", () => {
    expect(resolveCorrelationId(new Headers({ "x-request-id": "req-12345678" }))).toEqual({ id: "req-12345678", accepted: true })
    const minted = resolveCorrelationId(new Headers({ "x-correlation-id": "not ok!" }))
    expect(minted.accepted).toBe(false)
    expect(minted.id).toMatch(UUID_SHAPE)
  })
})

describe("closed outcome classes and Retry-After (spike 519)", () => {
  it("maps every status to a bounded class", () => {
    expect([200, 201, 204, 302].map(classifyApiOutcome)).toEqual(["ok", "ok", "ok", "ok"])
    expect(classifyApiOutcome(304)).toBe("not_modified")
    expect(classifyApiOutcome(400)).toBe("client_error")
    expect(classifyApiOutcome(401)).toBe("unauthorized")
    expect(classifyApiOutcome(403)).toBe("unauthorized")
    expect(classifyApiOutcome(404)).toBe("not_found")
    expect(classifyApiOutcome(409)).toBe("conflict")
    expect(classifyApiOutcome(412)).toBe("precondition_failed")
    expect(classifyApiOutcome(413)).toBe("payload_too_large")
    expect(classifyApiOutcome(429)).toBe("rate_limited")
    expect(classifyApiOutcome(503)).toBe("upstream_unavailable")
    expect(classifyApiOutcome(500)).toBe("server_error")
  })

  it("normalizes Retry-After to whole seconds in [1, 300]", () => {
    expect(retryAfterHeaderValue(2_000)).toBe("2")
    expect(retryAfterHeaderValue(1_200)).toBe("2")
    expect(retryAfterHeaderValue(0)).toBe("1")
    expect(retryAfterHeaderValue(86_400_000)).toBe("300")
    expect(retryAfterHeaderValue(Number.NaN)).toBe("1")
  })
})

describe("createApiRequestContext with phase-293 (spike 519)", () => {
  beforeEach(() => {
    process.env.FEATURE_PHASE_293 = "1"
    resetSecurityCounters()
  })
  afterEach(() => {
    delete process.env.FEATURE_PHASE_293
  })

  it("never echoes an unacceptable caller id", () => {
    const ctx = createApiRequestContext(
      new NextRequest("http://localhost/api/x", { headers: { "x-correlation-id": "my wallet is GBRPYHIL2CI3" } }),
      "/api/x",
    )
    expect(ctx.correlationId).toMatch(UUID_SHAPE)
    const res = ctx.json({ ok: true })
    expect(res.headers.get("x-correlation-id")).toBe(ctx.correlationId)
  })

  it("keeps a valid caller id end to end", () => {
    const ctx = createApiRequestContext(
      new NextRequest("http://localhost/api/x", { headers: { "x-correlation-id": "forge-req-0001" } }),
      "/api/x",
    )
    expect(ctx.json({ ok: true }).headers.get("x-correlation-id")).toBe("forge-req-0001")
  })

  it("counts outcomes under closed labels and notes propagated Retry-After", () => {
    const ctx = createApiRequestContext(new NextRequest("http://localhost/api/x"), "/api/x")
    ctx.json({}, { status: 200 })
    ctx.json({}, { status: 409 })
    ctx.json({}, { status: 429, headers: { "Retry-After": "2" } })
    ctx.json({}, { status: 503 })
    expect(getSecurityCounter("api_request_outcome")).toBe(4)
    expect(getSecurityCounter("api_retry_after_propagated")).toBe(1)
  })

  it("keeps the old behavior when phase-293 is off", () => {
    delete process.env.FEATURE_PHASE_293
    const ctx = createApiRequestContext(
      new NextRequest("http://localhost/api/x", { headers: { "x-correlation-id": "legacy id with spaces" } }),
      "/api/x",
    )
    expect(ctx.correlationId).toBe("legacy id with spaces")
    ctx.json({})
    expect(getSecurityCounter("api_request_outcome")).toBe(0)
  })
})

describe("middleware with phase-293 (spike 519)", () => {
  afterEach(() => {
    delete process.env.FEATURE_PHASE_293
  })

  it("forwards a validated id to the handler and returns it", async () => {
    process.env.FEATURE_PHASE_293 = "1"
    const { middleware } = await import("@/middleware")
    const res = await middleware(new NextRequest("http://localhost/api/explore", { headers: { "x-correlation-id": "abc def" } }))
    const id = res.headers.get("x-correlation-id")!
    expect(id).toMatch(UUID_SHAPE)
    // NextResponse.next({ request: { headers } }) exposes the forwarded request headers
    expect(res.headers.get("x-middleware-request-x-correlation-id")).toBe(id)
    expect(res.headers.get("x-content-type-options")).toBe("nosniff")
  })

  it("leaves non-API pages alone", async () => {
    process.env.FEATURE_PHASE_293 = "1"
    const { middleware } = await import("@/middleware")
    const res = await middleware(new NextRequest("http://localhost/dashboard"))
    expect(res.headers.get("x-correlation-id")).toBeNull()
  })
})

describe("soroban-rpc proxy Retry-After and failure detail (spike 519)", () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
    delete process.env.FEATURE_PHASE_293
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.resetModules()
  })

  async function callProxy() {
    vi.resetModules()
    vi.stubEnv("STELLAR_RPC_URL", "https://rpc.example.test/?apikey=SECRET-KEY-123")
    vi.stubEnv("STELLAR_RPC_FALLBACK_URLS", "")
    vi.stubEnv("NODE_ENV", "production")
    globalThis.fetch = vi.fn(async () => new Response("busy", { status: 429, headers: { "Retry-After": "7" } })) as typeof fetch
    vi.useFakeTimers({ toFake: ["setTimeout"] })
    const { POST } = await import("@/app/api/soroban-rpc/route")
    const pending = POST(new NextRequest("http://localhost/api/soroban-rpc", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "getLatestLedger" }),
    }))
    await vi.runAllTimersAsync()
    return pending
  }

  it("passes the upstream Retry-After on and never leaks the upstream URL", async () => {
    process.env.FEATURE_PHASE_293 = "1"
    const res = await callProxy()
    const body = await res.json()
    expect(res.headers.get("retry-after")).toBe("7")
    expect(body.error.data).toEqual({ retry_after_seconds: 7 })
    expect(body.id).toBe(9)
    expect(JSON.stringify(body)).not.toContain("SECRET-KEY-123")
    expect(JSON.stringify(body)).not.toContain("rpc.example.test")
  })

  it("redacts the upstream URL even with phase-293 off", async () => {
    const res = await callProxy()
    const body = await res.json()
    expect(JSON.stringify(body)).not.toContain("SECRET-KEY-123")
    expect(res.headers.get("retry-after")).toBeNull()
  })
})

describe("withHorizonBackoff Retry-After parsing (spike 519)", () => {
  afterEach(() => vi.useRealTimers())

  function horizonError(retryAfter: string) {
    return Object.assign(new Error("429"), {
      response: { status: 429, headers: { get: (k: string) => (k.toLowerCase() === "retry-after" ? retryAfter : null) } },
    })
  }

  it("waits for an HTTP-date Retry-After instead of retrying immediately", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.UTC(2026, 11, 21, 12, 0, 0))
    let calls = 0
    const run = withHorizonBackoff(async () => {
      calls += 1
      if (calls === 1) throw horizonError(new Date(Date.UTC(2026, 11, 21, 12, 0, 5)).toUTCString())
      return "ok"
    })
    await vi.advanceTimersByTimeAsync(4_000)
    expect(calls).toBe(1) // the old parseFloat(date) = NaN retried at once
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(run).resolves.toBe("ok")
    expect(calls).toBe(2)
  })

  it("caps a huge Retry-After", async () => {
    vi.useFakeTimers()
    let calls = 0
    const run = withHorizonBackoff(async () => {
      calls += 1
      if (calls === 1) throw horizonError("86400")
      return "ok"
    })
    await vi.advanceTimersByTimeAsync(HORIZON_MAX_BACKOFF_MS + 10)
    await expect(run).resolves.toBe("ok")
  })
})
