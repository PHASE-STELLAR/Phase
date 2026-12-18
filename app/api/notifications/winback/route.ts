/**
 * POST /api/notifications/winback
 * GET  /api/notifications/winback?wallet=&last_active=&experiment_id=&locale=
 *
 * phase-143 (issue #615): dormant-wallet winback with experiment cohorts.
 *
 * Flag off (NEXT_PUBLIC_FEATURE_PHASE_143 / FEATURE_PHASE_143 unset) → 404.
 *
 * GET  — evaluate dormancy and cohort; does NOT dispatch.
 * POST — evaluate + optionally dispatch when body.dispatch=true.
 *
 * Idempotency: a delivery_key (SHA-256 of walletHash|experimentId|dayBucket)
 * prevents duplicate messages under retry within the same UTC day.
 *
 * Conversion suppression: once a wallet is marked converted via
 * POST /api/notifications/winback/convert, all future evaluations return
 * eligible=false before any send.
 *
 * Warehouse: dispatched and suppressed events are recorded via
 * recordWarehouseEvent when phase-176 is on. Warehouse outage fails closed
 * (delivery continues; a winback_warehouse_failed counter is incremented).
 *
 * Rollback: unset the flag — routes 404, cohorts inert.
 */

import { type NextRequest, NextResponse } from "next/server"
import { isFeatureEnabled } from "@/lib/feature-flags"
import {
  evaluateWinbackCampaign,
  dispatchWinbackRecord,
  getWinbackStore,
  markWinbackConverted,
  queryLastActiveFromWarehouse,
  dormancyThresholdDays,
  type WinbackLocale,
} from "@/lib/churn-winback"
import { createNotification } from "@/lib/notification-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
} as const

function flagDisabled() {
  return NextResponse.json(
    { error: "phase-143 flag disabled (set NEXT_PUBLIC_FEATURE_PHASE_143=1)" },
    { status: 404, headers: CORS },
  )
}

function resolveLocale(raw: string | null | undefined): WinbackLocale {
  return raw?.trim().toLowerCase() === "es" ? "es" : "en"
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS })
}

// ── GET — evaluate only, no side-effects ────────────────────────────────────

export async function GET(request: NextRequest) {
  if (!isFeatureEnabled("phase-143")) return flagDisabled()

  const { searchParams } = new URL(request.url)
  const wallet = searchParams.get("wallet")?.trim()
  if (!wallet) {
    return NextResponse.json({ error: "Missing wallet parameter" }, { status: 400, headers: CORS })
  }

  const experimentId = searchParams.get("experiment_id")?.trim() ?? "winback_v1"
  const locale = resolveLocale(searchParams.get("locale"))

  // Prefer warehouse-derived last-active; fall back to query-param.
  const warehouseLastActive = queryLastActiveFromWarehouse(wallet)
  const paramLastActive = searchParams.get("last_active")
  const lastActiveMs = warehouseLastActive
    ?? (paramLastActive ? parseInt(paramLastActive, 10) : Date.now() - dormancyThresholdDays() * 24 * 60 * 60 * 1000)

  const store = await getWinbackStore()
  const prior = store.entries[wallet.toLowerCase()]

  const evaluation = await evaluateWinbackCampaign(
    wallet,
    { lastActiveMs, lastNotifiedMs: prior?.dispatchedAt },
    experimentId,
    Date.now(),
    locale,
  )

  return NextResponse.json(
    { enabled: true, evaluation, priorDispatch: prior ?? null },
    { status: 200, headers: CORS },
  )
}

// ── POST — evaluate + optional dispatch ────────────────────────────────────

export async function POST(request: NextRequest) {
  if (!isFeatureEnabled("phase-143")) return flagDisabled()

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
  const locale = resolveLocale(body.locale as string | undefined)

  // Prefer warehouse-derived last-active; fall back to body param.
  const warehouseLastActive = queryLastActiveFromWarehouse(wallet)
  const lastActiveMs =
    warehouseLastActive ??
    (typeof body.lastActiveMs === "number"
      ? body.lastActiveMs
      : Date.now() - dormancyThresholdDays() * 24 * 60 * 60 * 1000)

  const store = await getWinbackStore()
  const prior = store.entries[wallet.toLowerCase()]

  const activity =
    body.activity && typeof body.activity === "object"
      ? (body.activity as {
          hasUnfinishedQuest?: boolean
          brokenStreakDays?: number
          favoritedCollections?: number[]
          unreadSignals?: number
        })
      : undefined

  const nowMs = Date.now()
  const evaluation = await evaluateWinbackCampaign(
    wallet,
    { lastActiveMs, lastNotifiedMs: prior?.dispatchedAt, activity },
    experimentId,
    nowMs,
    locale,
  )

  let dispatched = false
  if (body.dispatch === true && evaluation.eligible && evaluation.cohort !== "control") {
    // Record delivery + warehouse event.
    await dispatchWinbackRecord(wallet, evaluation.cohort, evaluation.hook, experimentId, nowMs)

    // Notify in-app (non-blocking — notification creation failure must not
    // prevent the idempotency record from being written above).
    try {
      await createNotification(wallet, "winback_reactivation", {
        title: evaluation.title,
        body: evaluation.body,
        cohort: evaluation.cohort,
        hook: evaluation.hook,
        experimentId,
        locale,
      })
    } catch {
      // In-app notification is best-effort.
    }

    dispatched = true
  }

  return NextResponse.json({ ok: true, evaluation, dispatched }, { status: 200, headers: CORS })
}
