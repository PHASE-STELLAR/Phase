import { createHash, timingSafeEqual } from "node:crypto"
import { NextResponse } from "next/server"
import { isRestoreInProgress } from "@/lib/backup-snapshot"
import { isCronBlockedInPreview, previewTrustsVercelCronHeader } from "@/lib/preview-isolation"
import { incSecurityCounter } from "@/lib/security-counters"
import { serverLog } from "@/lib/server-logger"

type Env = Record<string, string | undefined>

/**
 * Constant-time secret comparison. Both sides are hashed to a fixed 32-byte
 * digest first so neither the content nor the length of `expected` leaks
 * through an early exit.
 */
export function cronSecretMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

/**
 * Single cron trust boundary shared by every `/api/cron/*` route:
 * - development without `CRON_SECRET` is open;
 * - `x-vercel-cron` is honoured only where `previewTrustsVercelCronHeader()`
 *   allows it (never in an isolated preview);
 * - otherwise a `Bearer <CRON_SECRET>` header must match in constant time.
 */
export function isCronRequestAuthorized(req: Request, env: Env = process.env): boolean {
  const cronSecret = env.CRON_SECRET?.trim()

  if (env.NODE_ENV === "development" && !cronSecret) return true

  if (req.headers.get("x-vercel-cron") && previewTrustsVercelCronHeader(env)) return true

  if (!cronSecret) {
    serverLog.warn("[cron] CRON_SECRET not configured")
    return false
  }

  const authHeader = req.headers.get("authorization")
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false
  return cronSecretMatches(authHeader.slice(7), cronSecret)
}

/** Returns a typed 401 response when the request is not a trusted cron caller, else `null`. */
export function authorizeCronRequest(req: Request, env: Env = process.env): NextResponse | null {
  if (isCronRequestAuthorized(req, env)) return null
  return NextResponse.json({ error: "Unauthorized - valid cron secret required" }, { status: 401 })
}

/**
 * Execution fences applied after auth: previews skip scheduled jobs unless
 * `PHASE_PREVIEW_CRON_ENABLED=1`, and nothing runs against half-restored data
 * while a restore marker is fresh (`503` + `Retry-After`).
 */
export async function guardCronExecution(env: Env = process.env): Promise<NextResponse | null> {
  if (isCronBlockedInPreview(env)) {
    incSecurityCounter("preview_cron_blocked")
    return NextResponse.json({ ok: true, skipped: "preview_cron_disabled" })
  }

  if (await isRestoreInProgress()) {
    return NextResponse.json(
      { error: "Restore in progress" },
      { status: 503, headers: { "Retry-After": "60" } },
    )
  }

  return null
}
