/**
 * Zero-trust request context helpers (spike 519 / issue #384, flag phase-293).
 *
 * Edge-safe: no Node built-ins, so middleware.ts can import this module.
 *
 * - A caller-supplied correlation id is a label we write into logs, response
 *   headers and dead-letter entries. It is only accepted when it looks like an
 *   id (8–128 chars of [A-Za-z0-9._:-]); anything else — free text, a wallet,
 *   an email, a 2KB blob — is replaced by a fresh UUID instead of echoed.
 * - Response outcomes are reduced to a closed set of classes, never a path,
 *   status text or caller value, so counters cannot grow per-request labels.
 * - Retry-After values are normalized to whole delta-seconds in a sane range.
 */

export const CORRELATION_HEADER = "x-correlation-id"
export const REQUEST_ID_HEADER = "x-request-id"

const CORRELATION_ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/
/** Shapes that would put an identity into logs even though they fit the id alphabet. */
const IDENTITY_SHAPES: readonly RegExp[] = [
  /^[GCMS][A-Z2-7]{55}$/, // Stellar account / contract / muxed / secret key
  /^0x[0-9a-fA-F]{40}$/, // EVM address
]

export function sanitizeCorrelationId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null
  const value = raw.trim()
  if (!CORRELATION_ID_SHAPE.test(value)) return null
  if (IDENTITY_SHAPES.some((shape) => shape.test(value))) return null
  return value
}

export function newCorrelationId(): string {
  return globalThis.crypto.randomUUID()
}

/** The validated incoming id (x-correlation-id, then x-request-id) or a new one. */
export function resolveCorrelationId(headers: Headers): { id: string; accepted: boolean } {
  const incoming =
    sanitizeCorrelationId(headers.get(CORRELATION_HEADER)) ??
    sanitizeCorrelationId(headers.get(REQUEST_ID_HEADER))
  return incoming ? { id: incoming, accepted: true } : { id: newCorrelationId(), accepted: false }
}

export type ApiOutcome =
  | "ok"
  | "not_modified"
  | "client_error"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "precondition_failed"
  | "payload_too_large"
  | "rate_limited"
  | "upstream_unavailable"
  | "server_error"

export function classifyApiOutcome(status: number): ApiOutcome {
  if (status === 304) return "not_modified"
  if (status < 400) return "ok"
  if (status === 401 || status === 403) return "unauthorized"
  if (status === 404) return "not_found"
  if (status === 409) return "conflict"
  if (status === 412 || status === 428) return "precondition_failed"
  if (status === 413) return "payload_too_large"
  if (status === 429) return "rate_limited"
  if (status === 502 || status === 503 || status === 504) return "upstream_unavailable"
  if (status >= 500) return "server_error"
  return "client_error"
}

export const MIN_RETRY_AFTER_SECONDS = 1
export const MAX_RETRY_AFTER_SECONDS = 300

/** Whole delta-seconds for a Retry-After header, clamped to [1, 300]. */
export function retryAfterHeaderValue(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.ceil(ms / 1000) : MIN_RETRY_AFTER_SECONDS
  return String(Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, seconds)))
}

/** Statuses for which a caller is told when to come back. */
export function expectsRetryAfter(status: number): boolean {
  return status === 429 || status === 503
}
