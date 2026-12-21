import { NextRequest, NextResponse } from "next/server"
import { adminAuthorizationFailure } from "@/lib/admin-key"
import { isPhase215Enabled } from "@/lib/webhook-subscriptions"
import { listDeliveries } from "@/lib/webhook-delivery-log"

/**
 * GET /api/admin/webhook-deliveries?subscription_id=... — delivery log for the
 * admin redelivery UI. Flag off → 404.
 */

export const dynamic = "force-dynamic"

function validateAdminAuth(req: NextRequest): NextResponse | null {
  const failure = adminAuthorizationFailure(req)
  return failure
    ? NextResponse.json({ error: failure.error }, { status: failure.status })
    : null
}

export async function GET(req: NextRequest) {
  if (!isPhase215Enabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }
  const authFailure = validateAdminAuth(req)
  if (authFailure) return authFailure
  const subscriptionId = req.nextUrl.searchParams.get("subscription_id") ?? undefined
  const deliveries = await listDeliveries(subscriptionId)
  return NextResponse.json({ ok: true, deliveries })
}
