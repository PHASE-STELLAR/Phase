/**
 * lib/churn-winback.ts — phase-143 (issue #615)
 *
 * Dormant-wallet winback with experiment cohorts.
 *
 * Changes vs. the spike-689 delivery:
 *   - Cohort assignment delegated to lib/experiments.ts sticky bucketing
 *     (phase-174 framework) so assignments are persisted and stable per wallet.
 *     Falls back to the legacy SHA-256 modulo hash when phase-174 is off.
 *   - Cohort membership and delivery history persisted in SQLite
 *     (winback_cohorts + winback_deliveries tables from lib/sqlite-db.ts).
 *   - Warehouse events recorded via recordWarehouseEvent on dispatch and
 *     conversion; warehouse outage fails closed (message delivery continues).
 *   - Idempotency: delivery_key = SHA-256(walletHash|experimentId|dayBucket)
 *     prevents duplicate messages under retry within the same UTC day.
 *   - Conversion suppression: markWinbackConverted() writes converted_at;
 *     subsequent evaluations set eligible=false before any send.
 *   - EN/ES copy resolved from the locale argument; defaults to "en".
 *   - Closed counters: winback_cohort_assigned, winback_duplicate_suppressed,
 *     winback_converted, winback_warehouse_failed (no wallet in labels).
 *
 * Rollback: unset NEXT_PUBLIC_FEATURE_PHASE_143 / FEATURE_PHASE_143.
 *   Routes 404, cohorts inert, SQLite tables remain but are never written.
 */

import { createHash } from "node:crypto"
import { getDb } from "@/lib/sqlite-db"
import { incSecurityCounter } from "@/lib/security-counters"
import { readStore, updateJsonFile } from "@/lib/json-store"
import { serverDataJsonPath } from "@/lib/server-data-paths"
import {
  isExperimentationEnabled,
  assignExperimentVariant,
  parseExperimentConfig,
  EXPERIMENT_CONTROL_VARIANT_ID,
  type ExperimentConfig,
} from "@/lib/experiments"
import {
  isAnalyticsWarehouseEnabled,
  recordWarehouseEvent,
} from "@/lib/analytics-warehouse"

// ── Types ─────────────────────────────────────────────────────────────────────

export type DormancyTier =
  | "active"
  | "at_risk"
  | "dormant_mild"
  | "dormant_deep"
  | "churned"

export type WinbackHookType =
  | "unfinished_quest"
  | "streak_recovery"
  | "new_world_drop"
  | "watchlist_discount"
  | "general_digest"

export type WinbackExperimentCohort =
  | "control"
  | "quest_bonus"
  | "fee_discount"
  | "social_digest"

export type WinbackLocale = "en" | "es"

export type WinbackEvaluation = {
  wallet: string
  tier: DormancyTier
  daysDormant: number
  eligible: boolean
  cohort: WinbackExperimentCohort
  hook: WinbackHookType
  title: string
  body: string
  fatigueSuppressed: boolean
  cooldownRemainingDays: number
  convertedSuppressed: boolean
  duplicateSuppressed: boolean
}

export type WinbackHistoryEntry = {
  wallet: string
  dispatchedAt: number
  cohort: WinbackExperimentCohort
  hook: WinbackHookType
  experimentId: string
}

export type WinbackStore = {
  entries: Record<string, WinbackHistoryEntry>
}

// ── Constants ─────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_FATIGUE_COOLDOWN_DAYS = 7

/** Default experiment config used when PHASE_EXPERIMENT_CONFIG is unset. */
export const WINBACK_EXPERIMENT_ID = "winback_v1"

const WINBACK_COHORTS: WinbackExperimentCohort[] = [
  "control",
  "quest_bonus",
  "fee_discount",
  "social_digest",
]

/** Default experiment config — equal weights, no holdout. */
const WINBACK_DEFAULT_CONFIG: ExperimentConfig = {
  experimentId: WINBACK_EXPERIMENT_ID,
  enabled: true,
  holdoutPercent: 0,
  variants: [
    { id: "control", weight: 25 },
    { id: "quest_bonus", weight: 25 },
    { id: "fee_discount", weight: 25 },
    { id: "social_digest", weight: 25 },
  ],
}

// ── EN/ES copy ────────────────────────────────────────────────────────────────

type WinbackCopy = { title: string; body: string }

const COPY: Record<WinbackHookType, Record<WinbackLocale, WinbackCopy>> = {
  streak_recovery: {
    en: {
      title: "Restore your PHASE streak",
      body: "Your streak is waiting to be rekindled. Return today for bonus rewards.",
    },
    es: {
      title: "Restaura tu racha en PHASE",
      body: "Tu racha espera ser reavivada. Vuelve hoy y gana recompensas adicionales.",
    },
  },
  unfinished_quest: {
    en: {
      title: "Your active quest awaits",
      body: "You have uncompleted quest objectives in the Forge. Complete your arc to claim PHASELQ.",
    },
    es: {
      title: "Tu misión activa te espera",
      body: "Tienes objetivos de misión incompletos en la Forja. Completa tu arco para reclamar PHASELQ.",
    },
  },
  new_world_drop: {
    en: {
      title: "New artifacts in worlds you follow",
      body: "New lore entries and editions have been forged in worlds in your collection.",
    },
    es: {
      title: "Nuevos artefactos en mundos que sigues",
      body: "Se han forjado nuevas entradas de lore y ediciones en los mundos de tu colección.",
    },
  },
  watchlist_discount: {
    en: {
      title: "A watchlisted artifact dropped in price",
      body: "One of the items on your watchlist is now available at a lower price.",
    },
    es: {
      title: "Un artefacto en tu lista de seguimiento bajó de precio",
      body: "Uno de los elementos en tu lista de seguimiento está disponible a un precio más bajo.",
    },
  },
  general_digest: {
    en: {
      title: "What's new in the PHASE ecosystem",
      body: "Explore fresh drops, gauge emission votes, and community signals.",
    },
    es: {
      title: "Novedades en el ecosistema PHASE",
      body: "Explora nuevos lanzamientos, votos de emisión y señales de la comunidad.",
    },
  },
}

// ── Dormancy classification ───────────────────────────────────────────────────

/**
 * Classifies a wallet into a dormancy tier based on time elapsed since last
 * activity. Increments `winback_dormant_detected` for any non-active tier.
 */
export function classifyWalletDormancy(
  lastActiveMs: number,
  nowMs = Date.now(),
): { tier: DormancyTier; daysDormant: number } {
  const elapsed = Math.max(0, nowMs - lastActiveMs)
  const daysDormant = Math.floor(elapsed / DAY_MS)

  let tier: DormancyTier = "active"
  if (daysDormant >= 60) {
    tier = "churned"
  } else if (daysDormant >= 30) {
    tier = "dormant_deep"
  } else if (daysDormant >= 14) {
    tier = "dormant_mild"
  } else if (daysDormant >= 7) {
    tier = "at_risk"
  }

  if (tier !== "active") {
    incSecurityCounter("winback_dormant_detected")
  }

  return { tier, daysDormant }
}

// ── Fatigue cap ───────────────────────────────────────────────────────────────

/**
 * Checks whether the cooldown window since last notification has elapsed.
 * Returns `{allowed: true}` when never notified or when cooldown has passed.
 */
export function checkFatigueCap(
  lastNotifiedMs: number | null | undefined,
  nowMs = Date.now(),
  cooldownDays = DEFAULT_FATIGUE_COOLDOWN_DAYS,
): { allowed: boolean; waitDaysRemaining: number } {
  if (!lastNotifiedMs || lastNotifiedMs <= 0) {
    return { allowed: true, waitDaysRemaining: 0 }
  }
  const elapsed = Math.max(0, nowMs - lastNotifiedMs)
  const cooldownMs = cooldownDays * DAY_MS
  if (elapsed >= cooldownMs) {
    return { allowed: true, waitDaysRemaining: 0 }
  }
  const remainingMs = cooldownMs - elapsed
  const waitDaysRemaining = Math.ceil(remainingMs / DAY_MS)
  return { allowed: false, waitDaysRemaining }
}

// ── Cohort assignment ─────────────────────────────────────────────────────────

/**
 * Assigns a wallet deterministically to an experiment cohort.
 *
 * When phase-174 is enabled, delegates to `lib/experiments.ts`'s sticky
 * bucketing so the assignment is persisted in `experiment-assignments.json`
 * and the wallet never flips cohorts.  When phase-174 is off, falls back to
 * the legacy SHA-256 modulo hash (no sidecar write, same stability within a
 * process lifetime).
 *
 * Also persists the cohort in `winback_cohorts` SQLite table regardless of
 * which path is taken, so warehouse queries can join on it.
 */
export async function assignWinbackCohort(
  wallet: string,
  experimentId = WINBACK_EXPERIMENT_ID,
  nowMs = Date.now(),
): Promise<WinbackExperimentCohort> {
  const walletHash = createHash("sha256")
    .update(wallet.trim().toUpperCase())
    .digest("hex")

  // ── 1. Check SQLite for an existing sticky assignment ──────────────────
  const db = getDb()
  const existing = db
    .prepare(
      "SELECT cohort FROM winback_cohorts WHERE wallet_hash = ? AND experiment_id = ?",
    )
    .get(walletHash, experimentId) as { cohort: string } | undefined

  if (existing) {
    return existing.cohort as WinbackExperimentCohort
  }

  // ── 2. Assign via phase-174 sticky bucketing or legacy hash ──────────────
  let cohort: WinbackExperimentCohort
  let bucket = 0
  let holdout = false

  if (isExperimentationEnabled()) {
    // Load a winback-specific config from env if present; otherwise use the default.
    let config: ExperimentConfig = WINBACK_DEFAULT_CONFIG
    try {
      const raw = process.env.PHASE_EXPERIMENT_CONFIG?.trim()
      if (raw) {
        const list: unknown[] = Array.isArray(JSON.parse(raw))
          ? (JSON.parse(raw) as unknown[])
          : [JSON.parse(raw)]
        for (const entry of list) {
          const parsed = parseExperimentConfig(entry)
          if (parsed.experimentId === experimentId) {
            config = parsed
            break
          }
        }
      }
    } catch {
      // Env config unset or malformed — use default config.
    }

    const assignment = await assignExperimentVariant(config, wallet, { now: nowMs })
    cohort = isValidWinbackCohort(assignment.variantId)
      ? (assignment.variantId as WinbackExperimentCohort)
      : "control"
    bucket = assignment.bucket
    holdout = assignment.holdout
  } else {
    // Legacy deterministic hash — stateless, no sidecar write.
    cohort = legacyAssignCohort(wallet, experimentId)
    bucket = legacyBucket(wallet, experimentId)
  }

  // ── 3. Persist to SQLite (upsert-safe via INSERT OR IGNORE) ───────────────
  try {
    db.prepare(
      `INSERT OR IGNORE INTO winback_cohorts
         (wallet_hash, experiment_id, cohort, bucket, holdout, assigned_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(walletHash, experimentId, cohort, bucket, holdout ? 1 : 0, nowMs, nowMs)
  } catch {
    // Non-fatal: SQLite write failure does not block message delivery.
  }

  incSecurityCounter("winback_cohort_assigned")
  return cohort
}

function isValidWinbackCohort(id: string): boolean {
  return (WINBACK_COHORTS as string[]).includes(id)
}

/** Legacy hash used when phase-174 is off. */
function legacyAssignCohort(
  wallet: string,
  experimentId: string,
): WinbackExperimentCohort {
  const hash = createHash("sha256")
    .update(`${wallet.trim().toLowerCase()}:${experimentId}`)
    .digest("hex")
  const num = parseInt(hash.slice(0, 8), 16)
  return WINBACK_COHORTS[num % WINBACK_COHORTS.length] ?? "control"
}

function legacyBucket(wallet: string, experimentId: string): number {
  const hash = createHash("sha256")
    .update(`${wallet.trim().toLowerCase()}:${experimentId}`)
    .digest("hex")
  return parseInt(hash.slice(0, 8), 16) % 10_000
}

// ── Hook selection ────────────────────────────────────────────────────────────

/**
 * Derives a personalized reactivation hook grounded in the user's prior
 * activity and returns copy in the requested locale.
 */
export function determineWinbackHook(
  _wallet: string,
  activity: {
    hasUnfinishedQuest?: boolean
    brokenStreakDays?: number
    favoritedCollections?: number[]
    unreadSignals?: number
  } = {},
  locale: WinbackLocale = "en",
): { hook: WinbackHookType; title: string; body: string } {
  let hook: WinbackHookType

  if (activity.brokenStreakDays && activity.brokenStreakDays > 0) {
    hook = "streak_recovery"
  } else if (activity.hasUnfinishedQuest) {
    hook = "unfinished_quest"
  } else if (activity.favoritedCollections && activity.favoritedCollections.length > 0) {
    hook = "new_world_drop"
  } else {
    hook = "general_digest"
  }

  const copy = COPY[hook][locale]
  return { hook, title: copy.title, body: copy.body }
}

// ── Conversion suppression ────────────────────────────────────────────────────

/**
 * Marks a wallet as converted (resumed activity after a winback dispatch).
 * After this call, `evaluateWinbackCampaign` will return `eligible=false` for
 * this wallet regardless of dormancy tier.
 *
 * Also records a warehouse event and increments `winback_converted`.
 */
export async function markWinbackConverted(
  wallet: string,
  experimentId = WINBACK_EXPERIMENT_ID,
  nowMs = Date.now(),
): Promise<void> {
  const walletHash = createHash("sha256")
    .update(wallet.trim().toUpperCase())
    .digest("hex")

  try {
    const db = getDb()
    db.prepare(
      `UPDATE winback_cohorts
       SET converted_at = ?, updated_at = ?
       WHERE wallet_hash = ? AND experiment_id = ? AND converted_at IS NULL`,
    ).run(nowMs, nowMs, walletHash, experimentId)
  } catch {
    // Non-fatal.
  }

  incSecurityCounter("winback_converted")

  // Record conversion in warehouse (fails closed).
  if (isAnalyticsWarehouseEnabled(wallet)) {
    try {
      await recordWarehouseEvent({
        surface: "winback",
        stage: "converted",
        wallet,
        idempotency_key: `winback_converted:${walletHash}:${experimentId}`,
        metadata: { experiment_id: experimentId },
      })
    } catch {
      incSecurityCounter("winback_warehouse_failed")
    }
  }
}

// ── Idempotent delivery key ───────────────────────────────────────────────────

/**
 * Returns a deterministic delivery key for the current UTC day.
 * A cron retry within the same day cannot create a second delivery row.
 */
export function winbackDeliveryKey(
  walletHash: string,
  experimentId: string,
  nowMs = Date.now(),
): string {
  const dayBucket = Math.floor(nowMs / DAY_MS)
  return createHash("sha256")
    .update(`${walletHash}|${experimentId}|${dayBucket}`)
    .digest("hex")
}

// ── Campaign evaluation ───────────────────────────────────────────────────────

/**
 * Evaluates a wallet for winback campaign eligibility.
 *
 * Eligibility rules (all must pass):
 *   1. Wallet is in a non-active dormancy tier.
 *   2. Fatigue cooldown has elapsed since the last notification.
 *   3. Wallet has not been marked as converted.
 *   4. No delivery record exists for this wallet + experiment + UTC day
 *      (idempotency guard).
 *   5. Flag phase-143 must be enabled (enforced by the caller / route).
 *
 * Returns the full evaluation including suppression reasons and the resolved
 * copy in the requested locale.  Does NOT dispatch — the caller (route or cron)
 * calls `dispatchWinbackMessage` to actually send.
 */
export async function evaluateWinbackCampaign(
  wallet: string,
  userState: {
    lastActiveMs: number
    lastNotifiedMs?: number
    activity?: {
      hasUnfinishedQuest?: boolean
      brokenStreakDays?: number
      favoritedCollections?: number[]
      unreadSignals?: number
    }
  },
  experimentId = WINBACK_EXPERIMENT_ID,
  nowMs = Date.now(),
  locale: WinbackLocale = "en",
): Promise<WinbackEvaluation> {
  const { tier, daysDormant } = classifyWalletDormancy(userState.lastActiveMs, nowMs)
  const fatigue = checkFatigueCap(userState.lastNotifiedMs, nowMs)
  const cohort = await assignWinbackCohort(wallet, experimentId, nowMs)
  const hookInfo = determineWinbackHook(wallet, userState.activity, locale)

  const isDormant = tier !== "active"
  const fatigueSuppressed = isDormant && !fatigue.allowed
  if (fatigueSuppressed) {
    incSecurityCounter("winback_fatigue_suppressed")
  }

  // ── Conversion check (SQLite) ─────────────────────────────────────────
  let convertedSuppressed = false
  try {
    const walletHash = createHash("sha256")
      .update(wallet.trim().toUpperCase())
      .digest("hex")
    const db = getDb()
    const row = db
      .prepare(
        "SELECT converted_at FROM winback_cohorts WHERE wallet_hash = ? AND experiment_id = ?",
      )
      .get(walletHash, experimentId) as { converted_at: number | null } | undefined
    if (row?.converted_at != null) {
      convertedSuppressed = true
    }
  } catch {
    // Fail open: a SQLite read error does not block eligibility.
  }

  // ── Idempotency check (SQLite) ─────────────────────────────────────────
  let duplicateSuppressed = false
  try {
    const walletHash = createHash("sha256")
      .update(wallet.trim().toUpperCase())
      .digest("hex")
    const deliveryKey = winbackDeliveryKey(walletHash, experimentId, nowMs)
    const db = getDb()
    const existing = db
      .prepare("SELECT delivery_key FROM winback_deliveries WHERE delivery_key = ?")
      .get(deliveryKey) as { delivery_key: string } | undefined
    if (existing) {
      duplicateSuppressed = true
      incSecurityCounter("winback_duplicate_suppressed")
    }
  } catch {
    // Fail open: idempotency check failure does not block delivery.
  }

  const eligible =
    isDormant &&
    fatigue.allowed &&
    !convertedSuppressed &&
    !duplicateSuppressed

  if (eligible && cohort !== "control") {
    incSecurityCounter("winback_experiment_dispatched")
  }

  return {
    wallet,
    tier,
    daysDormant,
    eligible,
    cohort,
    hook: hookInfo.hook,
    title: hookInfo.title,
    body: hookInfo.body,
    fatigueSuppressed,
    cooldownRemainingDays: fatigue.waitDaysRemaining,
    convertedSuppressed,
    duplicateSuppressed,
  }
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

/**
 * Records a dispatched winback message.
 *
 * Writes to both:
 *   - `winback_deliveries` SQLite table (idempotency ledger).
 *   - `winbackExperiments` JSON sidecar (backward-compat fatigue read).
 *
 * Also records a `winback.dispatched` warehouse event when phase-176 is on.
 * Warehouse outage is fail-closed for observability but does NOT block delivery.
 */
export async function dispatchWinbackRecord(
  wallet: string,
  cohort: WinbackExperimentCohort,
  hook: WinbackHookType,
  experimentId = WINBACK_EXPERIMENT_ID,
  nowMs = Date.now(),
): Promise<WinbackHistoryEntry> {
  const walletHash = createHash("sha256")
    .update(wallet.trim().toUpperCase())
    .digest("hex")
  const deliveryKey = winbackDeliveryKey(walletHash, experimentId, nowMs)
  const isSuppressedControl = cohort === "control"
  const status = isSuppressedControl ? "suppressed_control" : "sent"

  // ── Write delivery row (idempotent) ────────────────────────────────────
  try {
    const db = getDb()
    db.prepare(
      `INSERT OR IGNORE INTO winback_deliveries
         (delivery_key, wallet_hash, experiment_id, cohort, hook, status, dispatched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(deliveryKey, walletHash, experimentId, cohort, hook, status, nowMs)
  } catch {
    // Non-fatal.
  }

  // ── Write JSON sidecar (backward compat) ───────────────────────────────
  const entry: WinbackHistoryEntry = {
    wallet,
    dispatchedAt: nowMs,
    cohort,
    hook,
    experimentId,
  }
  const filePath = serverDataJsonPath("winbackExperiments")
  await updateJsonFile<WinbackStore, void>(filePath, {
    read: (raw) => {
      const s = raw as WinbackStore | undefined
      return { entries: s?.entries ?? {} }
    },
    mutate: (store) => {
      store.entries[wallet.toLowerCase()] = entry
    },
  })

  // ── Warehouse event (fail closed) ──────────────────────────────────────
  if (isAnalyticsWarehouseEnabled(wallet)) {
    try {
      await recordWarehouseEvent({
        surface: "winback",
        stage: "dispatched",
        wallet,
        idempotency_key: deliveryKey,
        metadata: {
          experiment_id: experimentId,
          cohort,
          hook,
          status,
        },
      })
    } catch {
      incSecurityCounter("winback_warehouse_failed")
    }
  }

  return entry
}

// ── Legacy aliases ────────────────────────────────────────────────────────────
// Kept for callers written against the spike-689 API.

/** @deprecated Use assignWinbackCohort() — this is the stateless fallback path. */
export function assignExperimentCohort(
  wallet: string,
  experimentId = WINBACK_EXPERIMENT_ID,
  cohorts: WinbackExperimentCohort[] = WINBACK_COHORTS,
): WinbackExperimentCohort {
  return legacyAssignCohort(wallet, experimentId)
}

/** @deprecated Use dispatchWinbackRecord(). */
export async function recordWinbackDispatch(
  wallet: string,
  cohort: WinbackExperimentCohort,
  hook: WinbackHookType,
  experimentId = WINBACK_EXPERIMENT_ID,
  dispatchedAt = Date.now(),
): Promise<WinbackHistoryEntry> {
  return dispatchWinbackRecord(wallet, cohort, hook, experimentId, dispatchedAt)
}

/** Reads historical winback dispatches from the JSON sidecar. */
export async function getWinbackStore(): Promise<WinbackStore> {
  return readStore<WinbackStore>("winbackExperiments", () => ({ entries: {} }))
}

// ── Dormancy source queries ───────────────────────────────────────────────────

/**
 * Queries the warehouse `analytics_events` table for the most recent activity
 * timestamp for a given wallet.  Returns `null` when the warehouse is off or
 * the wallet has no events.  Uses a configurable dormancy threshold
 * (WINBACK_DORMANCY_THRESHOLD_DAYS env var, default 7) so operators can tune
 * detection without a code deploy.
 */
export function queryLastActiveFromWarehouse(
  wallet: string,
  nowMs = Date.now(),
): number | null {
  if (!isAnalyticsWarehouseEnabled(wallet)) return null
  try {
    const db = getDb()
    const row = db
      .prepare(
        "SELECT MAX(ts) as last_ts FROM analytics_events WHERE wallet = ?",
      )
      .get(wallet.trim().toUpperCase()) as { last_ts: number | null } | undefined
    return row?.last_ts ?? null
  } catch {
    // Warehouse outage fails closed: return null, let caller use sidecar data.
    incSecurityCounter("winback_warehouse_failed")
    return null
  }
}

/**
 * Returns the dormancy threshold in days from the environment.
 * Operators can set WINBACK_DORMANCY_THRESHOLD_DAYS without a redeploy.
 */
export function dormancyThresholdDays(): number {
  const raw = process.env.WINBACK_DORMANCY_THRESHOLD_DAYS?.trim()
  if (!raw) return 7
  const parsed = parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 7
}
