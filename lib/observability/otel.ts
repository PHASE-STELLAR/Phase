export type OtelConfig = { endpoint?: string; enabled: boolean }
export function getOtelConfig(env: Record<string, string | undefined> = process.env): OtelConfig {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT
  return { endpoint, enabled: Boolean(endpoint && endpoint.trim()) }
}
export function scrubSpanAttributes(attrs: Record<string, unknown>) {
  const blocked = /(pinata_jwt|cron_secret|api[_-]?key|authorization|token|secret)/i
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(attrs)) out[k] = blocked.test(k) ? "[REDACTED]" : v
  return out
}
export function traceparentFor(traceId: string, spanId: string) {
  return `00-${traceId}-${spanId}-01`
}
