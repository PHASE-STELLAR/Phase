import { NextRequest, NextResponse } from "next/server"
import { authorizeCronRequest, guardCronExecution } from "@/lib/ops/cron-auth"
import { isRetentionErasureEnabled, runRetentionSweeps, RetentionErasureError } from "@/lib/retention-erasure"

export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  const unauthorized = authorizeCronRequest(req)
  if (unauthorized) return unauthorized

  if (!isRetentionErasureEnabled()) {
    return NextResponse.json(
      { error: "Retention sweeps are disabled (set NEXT_PUBLIC_FEATURE_PHASE_179=1)" },
      { status: 404 },
    )
  }

  const fenced = await guardCronExecution()
  if (fenced) return fenced

  try {
    const result = await runRetentionSweeps()
    return NextResponse.json({
      ok: true,
      total_removed: result.total_removed,
      sweeps: result.sweeps,
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    if (error instanceof RetentionErasureError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: 400 })
    }
    throw error
  }
}
