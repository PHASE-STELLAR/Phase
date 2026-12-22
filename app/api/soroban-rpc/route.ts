import { serverLog } from "@/lib/server-logger"
import { NextRequest, NextResponse } from "next/server"
import { backoffDelayMs, isPhase214Enabled, parseRetryAfter } from "@/lib/phase-transport-error"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { retryAfterHeaderValue } from "@/lib/edge-request-context"

/** Upstream Soroban JSON-RPC (solo servidor; el navegador llama a esta ruta en el mismo origen). */
const DEFAULT_SOROBAN_TESTNET_RPC = "https://soroban-testnet.stellar.org"

/**
 * `simulateTransaction` / `getLedgerEntries` al RPC público suelen tardar >10s; 10s provocaba timeouts
 * en cadena y fallos en cadena aunque el upstream respondiera bien después.
 * Override: `SOROBAN_PROXY_FETCH_TIMEOUT_MS` (Vercel Hobby ~10s de función → bajar a 8000 y aceptar más fallos, o subir plan).
 */
function proxyFetchTimeoutMs(): number {
  const raw = process.env.SOROBAN_PROXY_FETCH_TIMEOUT_MS?.trim()
  const n = raw ? Number.parseInt(raw, 10) : NaN
  if (Number.isFinite(n) && n >= 5_000 && n <= 120_000) return n
  // En local el RPC público suele ir justo; 60s reduce timeouts espúreos.
  if (process.env.NODE_ENV === "development") return 60_000
  return 45_000
}

function attemptsPerUrl(): number {
  // En dev el RPC público de testnet suele fallar en ráfaga; un intento extra ayuda sin alargar demasiado prod.
  return process.env.NODE_ENV === "development" ? 3 : 2
}

/**
 * Pausa entre reintentos al mismo upstream. Legacy: 1s, 2s, 4s… (acotado a 8).
 * Con phase-214: exponential backoff con jitter, límite superior y respeto a
 * `Retry-After` del upstream (phase-214 off = comportamiento anterior).
 */
function proxyRetryBackoffMs(attemptIndex: number, retryAfterHeader?: string | null): number {
  if (!isPhase214Enabled()) {
    const i = Math.max(0, Math.min(attemptIndex, 8))
    return 1000 * 2 ** i
  }
  return Math.round(
    backoffDelayMs(attemptIndex, parseRetryAfter(retryAfterHeader), {
      baseDelayMs: 1000,
      maxDelayMs: 8_000,
      maxRetryAfterMs: 30_000,
    }),
  )
}

/** HTTP que suelen ser transitorios en el RPC público de testnet. */
const RETRYABLE_HTTP = new Set([502, 503, 504, 429])

// Keep one warm function instance from amplifying a public RPC outage.
const MAX_IN_FLIGHT = 12
const CIRCUIT_FAILURE_LIMIT = 5
const CIRCUIT_COOLDOWN_MS = 10_000
let inFlight = 0
let consecutiveFailures = 0
let circuitOpenedAt = 0
/** Debe cubrir varias URLs × reintentos × timeout (p. ej. 3×2×45s); Vercel Pro permite hasta 300s. */
export const maxDuration = 300

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * Orden fijo (rotación): primero `STELLAR_RPC_URL` (o default SDF), luego cada entrada de
 * `STELLAR_RPC_FALLBACK_URLS` en orden, y al final el default SDF si no estaba ya en la lista.
 * Tras agotar los reintentos de una URL, el proxy pasa a la siguiente (backoff también entre URLs).
 */
function sorobanUpstreamCandidates(): string[] {
  const primary = process.env.STELLAR_RPC_URL?.trim() || DEFAULT_SOROBAN_TESTNET_RPC
  const extra = (process.env.STELLAR_RPC_FALLBACK_URLS ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s))
  const out: string[] = [primary, ...extra]
  if (!out.includes(DEFAULT_SOROBAN_TESTNET_RPC)) {
    out.push(DEFAULT_SOROBAN_TESTNET_RPC)
  }
  return [...new Set(out)]
}

/**
 * Cuando el upstream falla del todo, respondemos **HTTP 200** + JSON-RPC `error`.
 * Si usáramos 503, Axios del SDK lanza antes de leer el cuerpo → solo "Request failed with status code 503".
 */
function jsonRpcUpstreamError(
  message: string,
  rpcId: string | number | null,
  retryAfterMs: number | null = null,
): NextResponse {
  // phase-293 (spike 519): the longest Retry-After any upstream asked for is
  // passed on (header + error.data), so the wallet UI waits instead of
  // re-submitting into the same 429/503 storm. The JSON-RPC envelope and the
  // 200 status stay unchanged for existing SDK clients.
  const retryAfter = retryAfterMs !== null ? retryAfterHeaderValue(retryAfterMs) : null
  const body = JSON.stringify({
    jsonrpc: "2.0",
    error: {
      code: -32603,
      message,
      ...(retryAfter ? { data: { retry_after_seconds: Number(retryAfter) } } : {}),
    },
    id: rpcId,
  })
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...(retryAfter ? { "Retry-After": retryAfter } : {}),
    },
  })
}

/**
 * Spike 519: the failure detail names upstream URLs, which can carry an RPC
 * provider key in the query string. It reaches the browser only in development.
 */
function upstreamFailureMessage(lastFailure: string, urlsTried: number): string {
  if (process.env.NODE_ENV === "development") {
    return (
      `Soroban RPC no disponible tras reintentos (${lastFailure}). ` +
      `Si ves timeouts, sube SOROBAN_PROXY_FETCH_TIMEOUT_MS (p. ej. 90000) en local; en Vercel hace falta plan con funciones >10s o un RPC más rápido. ` +
      `También puedes fijar STELLAR_RPC_URL / STELLAR_RPC_FALLBACK_URLS.`
    )
  }
  return `Soroban RPC unavailable after retries (${urlsTried} upstream${urlsTried === 1 ? "" : "s"} tried).`
}

function parseJsonRpcId(rawBody: string): string | number | null {
  try {
    const j = JSON.parse(rawBody) as { id?: unknown }
    const id = j?.id
    if (typeof id === "number" || typeof id === "string") return id
  } catch {
    /* ignore */
  }
  return null
}

// ── Circuit Breaker & Rate Limiter (Issue #738) ──────────────────────────────
type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN"

interface CircuitStatus {
  state: CircuitState
  failures: number
  nextAttempt: number
  probesInFlight: number
  lastStateChange: number
}

const upstreamCircuits = new Map<string, CircuitStatus>()
/** Per-upstream cooldown, distinct from the process-wide CIRCUIT_COOLDOWN_MS above. */
const UPSTREAM_CIRCUIT_COOLDOWN_MS = 15_000
const FAILURE_THRESHOLD = 3
const MAX_HALF_OPEN_PROBES = 1
const PHASE_CIRCUIT_BREAKER_ENABLED = process.env.phase_circuit_breaker !== "false"

export function getUpstreamCircuitStatus(url: string): CircuitStatus {
  let status = upstreamCircuits.get(url)
  if (!status) {
    status = { state: "CLOSED", failures: 0, nextAttempt: 0, probesInFlight: 0, lastStateChange: Date.now() }
    upstreamCircuits.set(url, status)
  }
  if (status.state === "OPEN" && Date.now() >= status.nextAttempt) {
    status.state = "HALF_OPEN"
    status.lastStateChange = Date.now()
  }
  return status
}

export function recordUpstreamSuccess(url: string) {
  const status = getUpstreamCircuitStatus(url)
  status.state = "CLOSED"
  status.failures = 0
  status.probesInFlight = 0
  status.lastStateChange = Date.now()
}

export function recordUpstreamFailure(url: string, is429: boolean = false) {
  const status = getUpstreamCircuitStatus(url)
  status.failures += 1
  if (is429 || status.failures >= FAILURE_THRESHOLD) {
    status.state = "OPEN"
    status.nextAttempt = Date.now() + UPSTREAM_CIRCUIT_COOLDOWN_MS
    status.lastStateChange = Date.now()
  }
}

/**
 * Check if a probe can be issued for HALF_OPEN state.
 * Bounded probing prevents overwhelming a recovering upstream.
 */
export function canProbeHalfOpenCircuit(url: string): boolean {
  const status = getUpstreamCircuitStatus(url)
  if (status.state !== "HALF_OPEN") return true
  if (status.probesInFlight >= MAX_HALF_OPEN_PROBES) return false
  status.probesInFlight += 1
  return true
}

/**
 * Decrement probe counter after a half-open attempt completes.
 */
export function completeHalfOpenProbe(url: string) {
  const status = upstreamCircuits.get(url)
  if (status && status.probesInFlight > 0) {
    status.probesInFlight -= 1
  }
}

/**
 * Health status endpoint (no PII exposed).
 */
export interface CircuitBreakerHealth {
  enabled: boolean
  upstreams: Array<{
    url: string
    state: CircuitState
    failures: number
    stateChangedAgo: number
  }>
}

export function getCircuitBreakerHealth(): CircuitBreakerHealth {
  const now = Date.now()
  const upstreams = Array.from(upstreamCircuits.entries()).map(([url, status]) => ({
    url: url.replace(/^https?:\/\//, "").split("/")[0] || url,
    state: status.state,
    failures: status.failures,
    stateChangedAgo: now - status.lastStateChange,
  }))
  return { enabled: PHASE_CIRCUIT_BREAKER_ENABLED, upstreams }
}

/** Rate Limiting: 60 requests / minute per client identifier */
const clientRateLimitMap = new Map<string, { count: number; resetAt: number }>()
const RATE_LIMIT_WINDOW_MS = 60_000
const MAX_REQUESTS_PER_WINDOW = 60

export function checkProxyRateLimit(clientIp: string): boolean {
  const now = Date.now()
  const record = clientRateLimitMap.get(clientIp)
  if (!record || now >= record.resetAt) {
    clientRateLimitMap.set(clientIp, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS })
    return true
  }
  if (record.count >= MAX_REQUESTS_PER_WINDOW) {
    return false
  }
  record.count += 1
  return true
}

export async function POST(req: NextRequest) {
  const now = Date.now()
  if (circuitOpenedAt > 0 && now - circuitOpenedAt < CIRCUIT_COOLDOWN_MS) {
    return NextResponse.json(
      { error: "Soroban RPC temporarily unavailable; retry shortly." },
      { status: 503, headers: { "Retry-After": "10" } },
    )
  }
  if (inFlight >= MAX_IN_FLIGHT) {
    return NextResponse.json(
      { error: "Soroban RPC proxy is busy; retry shortly." },
      { status: 429, headers: { "Retry-After": "2" } },
    )
  }
  inFlight += 1

  try {
    let body: string
    try {
      body = await req.text()
    } catch {
      return NextResponse.json({ error: "invalid body" }, { status: 400 })
    }
    if (body.length > 2_000_000) {
      return NextResponse.json({ error: "body too large" }, { status: 413 })
    }

    const fetchTimeoutMs = proxyFetchTimeoutMs()
    const rpcId = parseJsonRpcId(body)
    /** Evita agotar `maxDuration` si hay muchas URLs en env. */
    const urls = sorobanUpstreamCandidates().slice(0, 5)
    const perUrl = attemptsPerUrl()
    let lastFailure = "unknown"
    let upstreamRetryAfterMs: number | null = null

  for (let urlIdx = 0; urlIdx < urls.length; urlIdx++) {
    const url = urls[urlIdx]!
    if (urlIdx > 0) {
      await sleep(proxyRetryBackoffMs(urlIdx - 1))
    }

    // Check circuit breaker state before attempting
    if (PHASE_CIRCUIT_BREAKER_ENABLED) {
      const circuitStatus = getUpstreamCircuitStatus(url)
      if (circuitStatus.state === "OPEN") {
        lastFailure = `${url} → circuit OPEN`
        continue
      }
      if (circuitStatus.state === "HALF_OPEN" && !canProbeHalfOpenCircuit(url)) {
        lastFailure = `${url} → too many HALF_OPEN probes`
        continue
      }
    }

    for (let attempt = 0; attempt < perUrl; attempt++) {
      const isHalfOpenProbe = PHASE_CIRCUIT_BREAKER_ENABLED && getUpstreamCircuitStatus(url).state === "HALF_OPEN"

      try {
        const upstream = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body,
          signal: AbortSignal.timeout(fetchTimeoutMs),
        })

        const text = await upstream.text()
        const ct = upstream.headers.get("Content-Type") || "application/json"

        if (upstream.ok) {
          consecutiveFailures = 0
          circuitOpenedAt = 0
          recordUpstreamSuccess(url)
          if (isHalfOpenProbe) completeHalfOpenProbe(url)
          return new NextResponse(text, {
            status: upstream.status,
            headers: { "Content-Type": ct },
          })
        }

        if (RETRYABLE_HTTP.has(upstream.status)) {
          lastFailure = `${url} → HTTP ${upstream.status}`
          recordUpstreamFailure(url, upstream.status === 429)
          if (isHalfOpenProbe) completeHalfOpenProbe(url)
          const askedMs = parseRetryAfter(upstream.headers.get("retry-after"))
          if (askedMs !== null) upstreamRetryAfterMs = Math.max(upstreamRetryAfterMs ?? 0, askedMs)
          if (attempt + 1 < perUrl) {
            await sleep(proxyRetryBackoffMs(attempt, upstream.headers.get("retry-after")))
            continue
          }
          break
        }

        recordUpstreamSuccess(url)
        if (isHalfOpenProbe) completeHalfOpenProbe(url)
        return new NextResponse(text, {
          status: upstream.status,
          headers: { "Content-Type": ct },
        })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        lastFailure = `${url} → ${msg}`
        recordUpstreamFailure(url, false)
        if (isHalfOpenProbe) completeHalfOpenProbe(url)
        if (attempt + 1 < perUrl) {
          await sleep(proxyRetryBackoffMs(attempt))
          continue
        }
        break
      }
    }
  }

    if (process.env.NODE_ENV === "development") {
      // eslint-disable-next-line no-console
      serverLog.error("[soroban-rpc] all upstream attempts failed", {
        lastFailure,
        timeoutMs: fetchTimeoutMs,
        urlsTried: urls.length,
      })
    }

    consecutiveFailures += 1
    if (consecutiveFailures >= CIRCUIT_FAILURE_LIMIT) {
      circuitOpenedAt = Date.now()
      consecutiveFailures = 0
    }

    return jsonRpcUpstreamError(
      upstreamFailureMessage(lastFailure, urls.length),
      rpcId,
      isFeatureEnabled("phase-293") ? upstreamRetryAfterMs : null,
    )
  } finally {
    inFlight -= 1
  }
}

export async function GET() {
  return new NextResponse("Method Not Allowed — use POST (Soroban JSON-RPC).", {
    status: 405,
    headers: { Allow: "POST" },
  })
}

// ── Spike 672: drop bursts reuse this proxy bulkhead/timeout path — no timeout change.
// Retry-After from upstream 429/503 propagates to callers; queue tickets pace Freighter
// signing so the herd does not amplify into RPC 503s.
