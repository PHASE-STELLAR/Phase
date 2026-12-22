import { NextRequest, NextResponse } from "next/server"
import { authorizeCronRequest, guardCronExecution } from "@/lib/ops/cron-auth"
import { evaluateSurfaceBudgets } from "@/lib/cost-budgets"

export const dynamic = "force-dynamic"
export const maxDuration = 60

/**
 * GET /api/cron/cost-budgets — spike 614 (phase-176).
 *
 * Hourly evaluation of per-surface cost budgets: rolls windows, refreshes the
 * halt cache, and fires deduped webhook alerts on warning/critical/recovery
 * transitions. Response envelope matches the faucet-health cron.
 */
export async function GET(req: NextRequest) {
  const unauthorized = authorizeCronRequest(req)
  if (unauthorized) return unauthorized

  const fenced = await guardCronExecution()
  if (fenced) return fenced

  try {
    const evaluation = await evaluateSurfaceBudgets({ sendAlerts: true })
    return NextResponse.json({
      ok: true,
      status: evaluation.halted.length > 0 ? "halted" : evaluation.enabled ? "ok" : "disabled",
      message: evaluation.enabled
        ? `${evaluation.surfaces.length} surfaces evaluated, ${evaluation.halted.length} halted, ${evaluation.alerted.length} alerted`
        : "phase-176 flag disabled",
      results: evaluation,
      timestamp: new Date().toISOString(),
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ ok: false, error: msg }, { status: 500 })
  }
}
