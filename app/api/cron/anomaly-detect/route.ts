import { NextRequest, NextResponse } from "next/server"
import { authorizeCronRequest, guardCronExecution } from "@/lib/ops/cron-auth"
import {
  isAnomalyDetectionEnabled,
  collectAnomalySample,
  detectAnomalies,
  normalizeBaselineStore,
  routeAnomalyAlerts,
} from "@/lib/anomaly-detection"
import { readStore, updateStore } from "@/lib/json-store"
import { incSecurityCounter } from "@/lib/security-counters"

export const dynamic = "force-dynamic"

export async function GET(req: NextRequest) {
  const unauthorized = authorizeCronRequest(req)
  if (unauthorized) return unauthorized

  if (!isAnomalyDetectionEnabled()) {
    return NextResponse.json(
      { error: "Anomaly detection is disabled (set NEXT_PUBLIC_FEATURE_PHASE_181=1)" },
      { status: 404 },
    )
  }

  const fenced = await guardCronExecution()
  if (fenced) return fenced

  const stored = await readStore<object>("anomalyBaselines", () => ({}))
  const baseline = normalizeBaselineStore(stored)
  const sample = await collectAnomalySample()
  const { findings, baseline: updated } = detectAnomalies(baseline, sample)

  await updateStore<object, void>("anomalyBaselines", (data) => {
    Object.assign(data, updated)
  })

  const { routed } = await routeAnomalyAlerts(findings)
  incSecurityCounter("anomaly_checks_run")

  return NextResponse.json({
    ok: true,
    checked_at: sample.ts,
    findings,
    alerts_routed: routed,
    timestamp: new Date().toISOString(),
  })
}
