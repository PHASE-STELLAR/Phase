import { isAllowedWebhookUrl } from "@/lib/webhook-ssrf"

export type Sep38Asset = string
export type Sep38Quote = { id: string; expires_at: string; price: string; sell_asset: Sep38Asset; buy_asset: Sep38Asset }
export type Sep38Price = { price: string; sell_asset: Sep38Asset; buy_asset: Sep38Asset }

export class Sep38Error extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

function assertAllowed(url: string, allowlist: string[]) {
  if (!isAllowedWebhookUrl(url, allowlist)) throw new Sep38Error("SSRF_BLOCKED", "Anchor URL not allowlisted")
}

async function getJson<T>(url: string, allowlist: string[], headers?: Record<string,string>): Promise<T> {
  assertAllowed(url, allowlist)
  const res = await fetch(url, { headers: { accept: "application/json", ...(headers || {}) } })
  if (!res.ok) throw new Sep38Error("ANCHOR_HTTP_ERROR", `Anchor request failed: ${res.status}`)
  return res.json() as Promise<T>
}

export async function discoverAnchorQuoteServer(tomlUrl: string, allowlist: string[]): Promise<string> {
  assertAllowed(tomlUrl, allowlist)
  const res = await fetch(tomlUrl)
  if (!res.ok) throw new Sep38Error("TOML_FETCH_FAILED", `stellar.toml fetch failed: ${res.status}`)
  const text = await res.text()
  const m = text.match(/ANCHOR_QUOTE_SERVER\s*=\s*"([^"]+)"/)
  if (!m?.[1]) throw new Sep38Error("QUOTE_SERVER_MISSING", "ANCHOR_QUOTE_SERVER missing")
  const server = m[1]
  assertAllowed(server, allowlist)
  return server.replace(/\/$/, "")
}

export async function getSep38Info(quoteServer: string, allowlist: string[]) {
  return getJson(`${quoteServer}/info`, allowlist)
}
export async function getSep38Prices(quoteServer: string, params: URLSearchParams, allowlist: string[]) {
  return getJson(`${quoteServer}/prices?${params.toString()}`, allowlist)
}
export async function getSep38Price(quoteServer: string, params: URLSearchParams, allowlist: string[]) {
  return getJson<Sep38Price>(`${quoteServer}/price?${params.toString()}`, allowlist)
}

export async function postSep38Quote(quoteServer: string, body: Record<string, unknown>, bearerToken: string, allowlist: string[]): Promise<Sep38Quote> {
  const url = `${quoteServer}/quote`
  assertAllowed(url, allowlist)
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearerToken}` }, body: JSON.stringify(body) })
  if (!res.ok) throw new Sep38Error("QUOTE_POST_FAILED", `Quote request failed: ${res.status}`)
  return res.json() as Promise<Sep38Quote>
}

export function assertQuoteNotExpired(quote: { expires_at: string }, now = Date.now()) {
  const exp = Date.parse(quote.expires_at)
  if (!Number.isFinite(exp) || exp <= now) throw new Sep38Error("QUOTE_EXPIRED", "SEP-38 quote expired")
}
