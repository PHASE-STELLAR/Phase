import { NextResponse } from "next/server"
import { verifyTelegramWebhookSecret } from "@/lib/integrations/telegram-tma"

const hits = new Map<string, { count: number; resetAt: number }>()
function rateLimit(chatId: string, max = 20, windowMs = 60_000) {
  const now = Date.now()
  const cur = hits.get(chatId)
  if (!cur || cur.resetAt <= now) { hits.set(chatId, { count: 1, resetAt: now + windowMs }); return true }
  if (cur.count >= max) return false
  cur.count += 1
  return true
}

export async function POST(req: Request) {
  const secret = req.headers.get("x-telegram-bot-api-secret-token") || undefined
  if (!verifyTelegramWebhookSecret(secret, process.env.TELEGRAM_WEBHOOK_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 })
  }
  const body = await req.json().catch(() => ({}))
  const chatId = String(body?.message?.chat?.id || "unknown")
  if (!rateLimit(chatId)) return NextResponse.json({ error: "rate_limited" }, { status: 429 })
  return NextResponse.json({ ok: true })
}
