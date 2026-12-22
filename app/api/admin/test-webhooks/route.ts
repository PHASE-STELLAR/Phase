import { NextRequest, NextResponse } from "next/server"
import { adminAuthorizationFailure } from "@/lib/admin-key"
import { testWebhooks } from "@/lib/webhook-alerts"

/**
 * Test webhook configuration
 * POST /api/admin/test-webhooks
 */

export const dynamic = 'force-dynamic'

function validateAdminAuth(req: NextRequest): NextResponse | null {
  const failure = adminAuthorizationFailure(req)
  return failure
    ? NextResponse.json({ error: failure.error }, { status: failure.status })
    : null
}

export async function POST(req: NextRequest) {
  const authFailure = validateAdminAuth(req)
  if (authFailure) return authFailure

  try {
    const result = await testWebhooks()
    
    return NextResponse.json({
      ok: true,
      message: "Webhook test messages sent",
      sent: result.sent,
      failed: result.failed,
      configured: result.sent.length > 0 ? result.sent : ["none"],
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
