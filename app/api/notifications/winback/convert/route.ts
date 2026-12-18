/**
 * POST /api/notifications/winback/convert
 *
 * phase-143 (issue #615): suppress-after-conversion rule.
 *
 * Records a wallet as converted (resumed first-party activity after a winback
 * dispatch). After this call, evaluateWinbackCampaign returns eligible=false
 * for this wallet regardless of dormancy tier, so no further winback messages
 * are sent.
 *
 * Also records a warehouse event and increments `winback_converted`.
 *
 * Flag off → 404.
 */

import { type NextRequest, NextResponse } from "next/server"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { markWinbackConverted } from "@/lib/churn-winback"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
} as const

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS })
}

export async function POST(request: NextRequest) {
  if (!isFeatureEnabled("phase-143")) {
    return NextResponse.json(
      { error: "phase-143 flag disabled (set NEXT_PUBLIC_FEATURE_PHASE_143=1)" },
      { status: 404, headers: CORS },
    )
  }

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: CORS })
  }

  const wallet = typeof body.wallet === "string" ? body.wallet.trim() : ""
  if (!wallet) {
    return NextResponse.json({ error: "Missing wallet field in body" }, { status: 400, headers: CORS })
  }

  const experimentId =
    typeof body.experimentId === "string" ? body.experimentId.trim() : "winback_v1"

  await markWinbackConverted(wallet, experimentId)

  return NextResponse.json({ ok: true, wallet, experimentId }, { status: 200, headers: CORS })
}
