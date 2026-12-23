import { NextRequest } from "next/server"
import { createApiRequestContext } from "@/lib/api-observability"
import { snapshotSignalVersionMetrics } from "@/lib/signal-version-metrics"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Process-local operational counters, including `signal_version_conflicts`.
 * Aggregate-only: no signal ids, wallets, or lore text are exported.
 */
export async function GET(request: NextRequest) {
  const api = createApiRequestContext(request, "/api/metrics")
  return api.json(
    {
      metrics: snapshotSignalVersionMetrics(),
      timestamp: new Date().toISOString(),
    },
    { status: 200, event: "metrics.snapshot" },
  )
}
