import { NextRequest, NextResponse } from "next/server"
import { getGatewayHealthSnapshot } from "@/lib/phase-protocol"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// phase-121: gateway health dashboard endpoint (rollback: unset NEXT_PUBLIC_FEATURE_PHASE_121)
function isPhase121Enabled(): boolean {
  const v = (process.env.NEXT_PUBLIC_FEATURE_PHASE_121 ?? process.env.FEATURE_PHASE_121 ?? "").trim().toLowerCase()
  return v === "1" || v === "true" || v === "yes" || v === "on"
}

/**
 * GET /api/phase-nft/gateway-health
 *
 * Returns the current gateway health snapshot for the operator dashboard.
 * Extracted from custodian-release to avoid the dashboard polling a write
 * endpoint and receiving 404s when phase-121 is off (issue #391).
 *
 * Query params:
 *   sort   = "score" | "latency" | "uptime"  (default: "score")
 *   limit  = 1–50                             (default: 20)
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isPhase121Enabled()) {
    return NextResponse.json(
      { ok: false, error: "Gateway health dashboard disabled (phase-121 flag off). Enable NEXT_PUBLIC_FEATURE_PHASE_121=1." },
      { status: 404, headers: { "Cache-Control": "no-store", "X-Phase-Flag": "phase-121" } },
    )
  }

  const wantJson = request.headers.get("accept")?.includes("application/json") ?? true
  if (!wantJson) {
    return NextResponse.json({ ok: false, error: "Accept: application/json required" }, { status: 400 })
  }

  const url = new URL(request.url)
  const sort = url.searchParams.get("sort") ?? "score"
  const limitRaw = url.searchParams.get("limit")
  const limit = limitRaw ? Math.max(1, Math.min(50, parseInt(limitRaw, 10) || 20)) : 20

  if (!["score", "latency", "uptime"].includes(sort)) {
    return NextResponse.json({ ok: false, error: "Invalid sort (score|latency|uptime)" }, { status: 400 })
  }

  const snapshot = getGatewayHealthSnapshot()
  let gateways = [...snapshot.gateways]
  if (sort === "latency") gateways.sort((a, b) => a.avgLatencyMs - b.avgLatencyMs)
  else if (sort === "uptime") gateways.sort((a, b) => b.uptime - a.uptime)
  gateways = gateways.slice(0, limit)

  return NextResponse.json(
    { ok: true, enabled: snapshot.enabled, updatedAt: snapshot.updatedAt, bestGateway: snapshot.bestGateway, worstGateway: snapshot.worstGateway, gateways },
    { headers: { "Cache-Control": "no-store", "X-Phase-Flag": "phase-121" } },
  )
}
