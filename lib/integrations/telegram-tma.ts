import crypto from "node:crypto"

export type TelegramInitData = Record<string, string>

export function parseInitData(initData: string): TelegramInitData {
  const params = new URLSearchParams(initData)
  const out: TelegramInitData = {}
  for (const [k, v] of params.entries()) out[k] = v
  return out
}

export function verifyTelegramInitData(initData: string, botToken: string, maxAgeSec = 600, nowSec = Math.floor(Date.now()/1000)): { ok: boolean; reason?: string; userId?: string } {
  const data = parseInitData(initData)
  const hash = data.hash
  if (!hash) return { ok: false, reason: "missing_hash" }
  const authDate = Number(data.auth_date || "0")
  if (!Number.isFinite(authDate) || authDate <= 0) return { ok: false, reason: "missing_auth_date" }
  if (Math.abs(nowSec - authDate) > maxAgeSec) return { ok: false, reason: "expired_auth_date" }
  const checkString = Object.keys(data).filter(k => k !== "hash").sort().map(k => `${k}=${data[k]}`).join("\n")
  const secret = crypto.createHmac("sha256", "WebAppData").update(botToken).digest()
  const computed = crypto.createHmac("sha256", secret).update(checkString).digest("hex")
  const a = Buffer.from(computed, "hex")
  const b = Buffer.from(hash, "hex")
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "bad_hash" }
  let userId: string | undefined
  try { userId = data.user ? String(JSON.parse(data.user).id) : undefined } catch { userId = undefined }
  return { ok: true, userId }
}

export function verifyTelegramWebhookSecret(headerValue: string | undefined, expected: string | undefined): boolean {
  if (!expected) return false
  if (!headerValue) return false
  const a = Buffer.from(headerValue)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a,b)
}
