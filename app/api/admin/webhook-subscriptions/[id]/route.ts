import { NextRequest, NextResponse } from "next/server"
import { adminAuthorizationFailure } from "@/lib/admin-key"
import { isPhase215Enabled } from "@/lib/webhook-subscriptions"
import {
  deleteSubscription,
  getSubscription,
  rotateSubscriptionSecret,
} from "@/lib/webhook-subscriptions"

/**
 * DELETE /api/admin/webhook-subscriptions/[id]            - remove a subscription
 * POST   /api/admin/webhook-subscriptions/[id]?rotate=1    - rotate its secret
 *
 * Flag: phase-215 (phase-154 precursor). See ../route.ts for the shared admin-auth convention.
 */

export const dynamic = "force-dynamic"

function validateAdminAuth(req: NextRequest): NextResponse | null {
  const failure = adminAuthorizationFailure(req)
  return failure
    ? NextResponse.json({ error: failure.error }, { status: failure.status })
    : null
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isPhase215Enabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }
  const authFailure = validateAdminAuth(req)
  if (authFailure) return authFailure

  const { id } = await params
  const removed = await deleteSubscription(id)
  if (!removed) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 })
  }
  return NextResponse.json({ ok: true })
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isPhase215Enabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }
  const authFailure = validateAdminAuth(req)
  if (authFailure) return authFailure

  const { id } = await params
  const rotate = req.nextUrl.searchParams.get("rotate")
  if (!rotate) {
    return NextResponse.json({ error: "Specify ?rotate=1 to rotate the secret" }, { status: 400 })
  }

  const existing = await getSubscription(id)
  if (!existing) {
    return NextResponse.json({ error: "Subscription not found" }, { status: 404 })
  }

  const secret = await rotateSubscriptionSecret(id)
  return NextResponse.json({ ok: true, secret })
}
