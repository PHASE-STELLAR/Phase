import { isAllowedWebhookUrl } from "@/lib/webhook-ssrf"

export type Sep06Status = "incomplete" | "pending_user_transfer_start" | "pending_anchor" | "pending_external" | "completed" | "error" | "refunded"
export type Sep06Tx = { id: string; kind: string; status: Sep06Status; amount_in?: string; amount_out?: string; message?: string }

export class Sep06Error extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

function assertAllowed(url: string, allowlist: string[]) {
  if (!isAllowedWebhookUrl(url, allowlist)) throw new Sep06Error("SSRF_BLOCKED", "Anchor URL not allowlisted")
}
async function getJson<T>(url: string, allowlist: string[], headers?: Record<string,string>): Promise<T> {
  assertAllowed(url, allowlist)
  const res = await fetch(url, { headers: { accept: "application/json", ...(headers || {}) } })
  if (!res.ok) throw new Sep06Error("ANCHOR_HTTP_ERROR", `Anchor request failed: ${res.status}`)
  return res.json() as Promise<T>
}

export async function getSep06Info(transferServer: string, allowlist: string[]) {
  return getJson(`${transferServer}/info`, allowlist)
}
export async function getSep06Deposit(transferServer: string, params: URLSearchParams, bearerToken: string, allowlist: string[]) {
  return getJson(`${transferServer}/deposit?${params.toString()}`, allowlist, { authorization: `Bearer ${bearerToken}` })
}
export async function getSep06Withdraw(transferServer: string, params: URLSearchParams, bearerToken: string, allowlist: string[]) {
  return getJson(`${transferServer}/withdraw?${params.toString()}`, allowlist, { authorization: `Bearer ${bearerToken}` })
}
export async function getSep06Transaction(transferServer: string, id: string, bearerToken: string, allowlist: string[]) {
  const q = new URLSearchParams({ id })
  return getJson<{ transaction: Sep06Tx }>(`${transferServer}/transaction?${q.toString()}`, allowlist, { authorization: `Bearer ${bearerToken}` })
}
export async function getSep06Transactions(transferServer: string, params: URLSearchParams, bearerToken: string, allowlist: string[]) {
  return getJson<{ transactions: Sep06Tx[] }>(`${transferServer}/transactions?${params.toString()}`, allowlist, { authorization: `Bearer ${bearerToken}` })
}

export function normalizeSep06Status(status: string): Sep06Status {
  const known: Sep06Status[] = ["incomplete","pending_user_transfer_start","pending_anchor","pending_external","completed","error","refunded"]
  return (known.includes(status as Sep06Status) ? status : "error") as Sep06Status
}
