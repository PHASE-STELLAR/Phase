/**
 * Server-side persistence and merge for the Yjs CRDT lore draft described in
 * `lib/signal-crdt.ts`.
 *
 * ## Concurrency argument
 *
 * `mergeSignalLoreUpdate` is the only writer. In the JSON fallback it runs
 * under a per-file lock and writes atomically (temp+rename); in Postgres it
 * runs in a transaction serialized with a per-signal advisory lock. Inside the
 * lock, Yjs applies updates commutatively, associatively, and idempotently:
 *
 *   merge(merge(base, a), b) === merge(merge(base, b), a)
 *
 * so arrival order does not matter and resubmitting the same update is a no-op
 * rather than a duplicated edit. The draft is scratch state: it is promoted to
 * a committed revision only through `PUT /api/signals/[id]` with `If-Match`.
 *
 * Feature flag: phase-141 (NEXT_PUBLIC_FEATURE_PHASE_141 / FEATURE_PHASE_141)
 * Rollback: unset the flag — sync routes return 404 and the collaborative panel
 * is hidden; PUT still works as an If-Match-guarded replacement. Draft rows
 * stay as inert scratch state; no migration to undo.
 */
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { readFileSync as readFileSyncNode } from "node:fs"
import path from "node:path"
import { nanoid } from "nanoid"
import * as Y from "yjs"
import { serverDataJsonPath } from "@/lib/server-data-paths"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { isPostgresSignalStoreEnabled } from "@/lib/signal-store-core"
import { getSignal } from "@/lib/signal-store"
import { recordSignalCrdtMerge } from "@/lib/signal-version-metrics"
import {
  createSignalLoreDoc,
  decodeSignalLoreUpdate,
  editSignalLoreField,
  encodeSignalLoreBytes,
  encodeSignalLoreStateVector,
  isSignalLoreStateVectorValid,
  isSignalLoreUpdateValid,
  readSignalLore,
  seedSignalLore,
  signalLoreIsUpToDate,
  type SignalLoreSnapshot,
  type SignalLoreUpdate,
} from "@/lib/signal-crdt"

export function isSignalCrdtEnabled(): boolean {
  return isFeatureEnabled("phase-141")
}

export function flag141RollbackNote(): string {
  return "Rollback phase-141: unset NEXT_PUBLIC_FEATURE_PHASE_141 / FEATURE_PHASE_141 or set to 0/false and restart. GET/POST /api/signals/[id]/crdt return 404 and the collaborative draft panel is hidden; PUT /api/signals/[id] still works on its own as an If-Match-guarded full replacement. Existing signal_crdt_* rows stay on disk as inert scratch state (no migration to undo)."
}

export class SignalCrdtError extends Error {
  code: "FLAG_DISABLED" | "NOT_FOUND" | "VALIDATION_FAILED"

  constructor(code: SignalCrdtError["code"], message: string) {
    super(message)
    this.name = "SignalCrdtError"
    this.code = code
  }
}

/** Refuse absurd payloads rather than folding unbounded state into a draft. */
export const MAX_CRDT_UPDATE_CHARS = 256 * 1024
/** Tail rows kept for contributor attribution; the snapshot already has the ops. */
export const COMPACT_AFTER_UPDATES = 64

export type SignalLoreContributor = {
  wallet: string
  updates: number
  last_seen_at: number
}

export type SignalLoreDraft = {
  signalId: string
  /** Rendered draft, for the editor and for server-side assertions. */
  snapshot: SignalLoreSnapshot
  /**
   * Yjs sync step 2: every operation `sinceStateVector` is missing. With no
   * `sinceStateVector` this is the full document state, so a fresh replica can
   * bootstrap from it in one request.
   */
  update: SignalLoreUpdate
  /** The document's own state vector, for the client to diff against later. */
  stateVector: SignalLoreUpdate
  /** How many updates have been folded in, for the "n contributors" readout. */
  updateCount: number
  contributors: SignalLoreContributor[]
  updatedAt: number
}

export type MergeSignalLoreResult = {
  draft: SignalLoreDraft
  /** True when the update carried operations the stored draft had not seen. */
  concurrent: boolean
}

type CrdtUpdateRecord = {
  id: string
  update_b64: string
  author_wallet: string
  created_at: number
}

type CrdtDocRecord = {
  signal_id: string
  snapshot_b64: string
  state_vector_b64: string
  update_count: number
  created_at: number
  updated_at: number
  updates: CrdtUpdateRecord[]
}

type SignalCrdtStore = Record<string, CrdtDocRecord>

// ── JSON sidecar locking / persistence ─────────────────────────────────────

const crdtLocks = new Map<string, Promise<void>>()

async function withCrdtLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const previous = crdtLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => gate)
  crdtLocks.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (crdtLocks.get(key) === tail) crdtLocks.delete(key)
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error
}

async function readCrdtStore(filePath: string): Promise<SignalCrdtStore> {
  try {
    const raw = await readFile(filePath, "utf8")
    if (!raw.trim()) return {}
    return JSON.parse(raw) as SignalCrdtStore
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return {}
    throw error
  }
}

function readCrdtStoreSync(filePath: string): SignalCrdtStore {
  try {
    const raw = readFileSyncNode(filePath, "utf8")
    if (!raw.trim()) return {}
    return JSON.parse(raw) as SignalCrdtStore
  } catch {
    return {}
  }
}

async function writeCrdtStore(filePath: string, data: SignalCrdtStore): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${nanoid(8)}.tmp`
  try {
    await writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8")
    await rename(tmpPath, filePath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

// ── Draft helpers ───────────────────────────────────────────────────────────

function loadDoc(record: CrdtDocRecord): Y.Doc {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, decodeSignalLoreUpdate(record.snapshot_b64))
  return doc
}

function readContributors(record: CrdtDocRecord): SignalLoreContributor[] {
  const byWallet = new Map<string, SignalLoreContributor>()
  for (const update of record.updates ?? []) {
    const existing = byWallet.get(update.author_wallet)
    if (existing) {
      existing.updates += 1
      existing.last_seen_at = Math.max(existing.last_seen_at, update.created_at)
    } else {
      byWallet.set(update.author_wallet, {
        wallet: update.author_wallet,
        updates: 1,
        last_seen_at: update.created_at,
      })
    }
  }
  return [...byWallet.values()]
    .sort((a, b) => a.last_seen_at - b.last_seen_at || a.wallet.localeCompare(b.wallet))
    .slice(0, 50)
}

function toDraft(
  signalId: string,
  record: CrdtDocRecord,
  doc: Y.Doc,
  sinceStateVector?: SignalLoreUpdate,
): SignalLoreDraft {
  const diff = sinceStateVector
    ? Y.encodeStateAsUpdate(doc, decodeSignalLoreUpdate(sinceStateVector))
    : Y.encodeStateAsUpdate(doc)
  return {
    signalId,
    snapshot: readSignalLore(doc),
    update: encodeSignalLoreBytes(diff),
    stateVector: encodeSignalLoreStateVector(doc),
    updateCount: record.update_count,
    contributors: readContributors(record),
    updatedAt: record.updated_at,
  }
}

async function ensureDocRecord(
  store: SignalCrdtStore,
  signalId: string,
  now: number,
): Promise<{ record: CrdtDocRecord; created: boolean }> {
  const existing = store[signalId]
  if (existing) return { record: existing, created: false }

  const signal = await getSignal(signalId)
  if (!signal) throw new SignalCrdtError("NOT_FOUND", "Signal not found")

  const doc = createSignalLoreDoc()
  seedSignalLore(doc, { title: signal.title, body: signal.body })
  const record: CrdtDocRecord = {
    signal_id: signalId,
    snapshot_b64: encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc)),
    state_vector_b64: encodeSignalLoreStateVector(doc),
    update_count: 0,
    created_at: now,
    updated_at: now,
    updates: [],
  }
  store[signalId] = record
  return { record, created: true }
}

function validateUpdate(update: unknown): Uint8Array {
  if (typeof update !== "string" || update.length === 0) {
    throw new SignalCrdtError("VALIDATION_FAILED", "update required")
  }
  if (update.length > MAX_CRDT_UPDATE_CHARS) {
    throw new SignalCrdtError("VALIDATION_FAILED", "update too large")
  }
  let bytes: Uint8Array
  try {
    bytes = decodeSignalLoreUpdate(update)
  } catch {
    throw new SignalCrdtError("VALIDATION_FAILED", "update is not valid base64")
  }
  if (!isSignalLoreUpdateValid(bytes)) {
    throw new SignalCrdtError("VALIDATION_FAILED", "update is not a valid Yjs update")
  }
  return bytes
}

// ── Public API ──────────────────────────────────────────────────────────────

export async function mergeSignalLoreUpdate(
  signalId: string,
  update: SignalLoreUpdate,
  authorWallet: string,
  opts: { sinceStateVector?: SignalLoreUpdate; [key: string]: unknown } = {},
): Promise<MergeSignalLoreResult> {
  if (!isSignalCrdtEnabled()) {
    throw new SignalCrdtError("FLAG_DISABLED", "phase-141 disabled")
  }
  const signal = await getSignal(signalId)
  if (!signal) {
    throw new SignalCrdtError("NOT_FOUND", "Signal not found")
  }
  const bytes = validateUpdate(update)

  if (isPostgresSignalStoreEnabled()) {
    const { pgMergeSignalLoreUpdate } = await import("@/lib/signal-crdt-store-postgres")
    return pgMergeSignalLoreUpdate(signalId, update, authorWallet, bytes, opts)
  }

  const filePath = serverDataJsonPath("signalCrdt")
  return withCrdtLock(filePath, async () => {
    const store = await readCrdtStore(filePath)
    const now = Date.now()
    const { record } = await ensureDocRecord(store, signalId, now)
    const doc = loadDoc(record)

    const concurrent = !signalLoreIsUpToDate(doc, bytes)
    Y.applyUpdate(doc, bytes)

    const updateCount = record.update_count + 1
    let updates = [
      ...(record.updates ?? []),
      {
        id: nanoid(12),
        update_b64: update,
        author_wallet: authorWallet,
        created_at: now,
      },
    ]
    if (updates.length > COMPACT_AFTER_UPDATES) updates = []

    const nextRecord: CrdtDocRecord = {
      ...record,
      snapshot_b64: encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc)),
      state_vector_b64: encodeSignalLoreStateVector(doc),
      update_count: updateCount,
      updated_at: now,
      updates,
    }
    store[signalId] = nextRecord
    await writeCrdtStore(filePath, store)
    recordSignalCrdtMerge(concurrent)
    return {
      draft: toDraft(signalId, nextRecord, doc, opts.sinceStateVector),
      concurrent,
    }
  })
}

/**
 * Reads a signal's draft. With `sinceStateVector` this is the Yjs sync step-2
 * reply and returns only what the caller is missing; without one it returns
 * the whole document.
 */
export async function readSignalLoreDraft(
  signalId: string,
  sinceStateVector?: SignalLoreUpdate,
): Promise<SignalLoreDraft> {
  if (!isSignalCrdtEnabled()) {
    throw new SignalCrdtError("FLAG_DISABLED", "phase-141 disabled")
  }
  if (sinceStateVector !== undefined) {
    // Validate early so a malformed state vector produces a clear 400-class
    // error instead of an opaque base64 failure.
    if (typeof sinceStateVector !== "string" || sinceStateVector.length === 0) {
      throw new SignalCrdtError("VALIDATION_FAILED", "state_vector must be a base64 string")
    }
    try {
      decodeSignalLoreUpdate(sinceStateVector)
    } catch {
      throw new SignalCrdtError("VALIDATION_FAILED", "state_vector is not valid base64")
    }
    if (!isSignalLoreStateVectorValid(sinceStateVector)) {
      throw new SignalCrdtError("VALIDATION_FAILED", "state_vector is not a valid Yjs state vector")
    }
  }

  if (isPostgresSignalStoreEnabled()) {
    const { pgReadSignalLoreDraft } = await import("@/lib/signal-crdt-store-postgres")
    return pgReadSignalLoreDraft(signalId, sinceStateVector)
  }

  const filePath = serverDataJsonPath("signalCrdt")
  return withCrdtLock(filePath, async () => {
    const store = await readCrdtStore(filePath)
    const now = Date.now()
    const { record, created } = await ensureDocRecord(store, signalId, now)
    if (created) await writeCrdtStore(filePath, store)
    const doc = loadDoc(record)
    return toDraft(signalId, record, doc, sinceStateVector)
  })
}

/**
 * Repoints an existing draft at newly committed lore by editing the live
 * `Y.Text` fields in place, rather than replacing the Y.Doc. Existing replicas
 * already hold operations on those text types, so in-place edits compose and
 * converge; a brand-new Y.Doc with a fresh client id would not, because its
 * `lore` map writes would race the original root entries. Keeps the draft's
 * causal history and contributor attribution intact.
 */
export async function syncSignalLoreDraftToCommitted(
  signalId: string,
  snapshot?: Partial<SignalLoreSnapshot>,
): Promise<void> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgSyncSignalLoreDraftToCommitted } = await import(
      "@/lib/signal-crdt-store-postgres"
    )
    return pgSyncSignalLoreDraftToCommitted(signalId, snapshot)
  }

  const filePath = serverDataJsonPath("signalCrdt")
  await withCrdtLock(filePath, async () => {
    const store = await readCrdtStore(filePath)
    const now = Date.now()
    const { record } = await ensureDocRecord(store, signalId, now)
    const target = snapshot ?? (await getSignal(signalId))
    if (!target) return

    const doc = loadDoc(record)
    let changed = false
    if (typeof target.title === "string") {
      changed = editSignalLoreField(doc, "title", target.title) || changed
    }
    if (typeof target.body === "string") {
      changed = editSignalLoreField(doc, "body", target.body) || changed
    }
    if (!changed) return

    store[signalId] = {
      ...record,
      snapshot_b64: encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc)),
      state_vector_b64: encodeSignalLoreStateVector(doc),
      updated_at: now,
    }
    await writeCrdtStore(filePath, store)
  })
}

/** Drops a signal's draft so the next read reseeds it from committed lore. */
export async function resetSignalLoreDraft(signalId: string): Promise<void> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgResetSignalLoreDraft } = await import("@/lib/signal-crdt-store-postgres")
    return pgResetSignalLoreDraft(signalId)
  }
  const filePath = serverDataJsonPath("signalCrdt")
  await withCrdtLock(filePath, async () => {
    const store = await readCrdtStore(filePath)
    if (store[signalId]) {
      delete store[signalId]
      await writeCrdtStore(filePath, store)
    }
  })
}

export function getSignalLoreDraftStats(signalId: string): {
  enabled: boolean
  exists: boolean
  updateCount: number
  tailRows: number
  contributors: number
} {
  const store = readCrdtStoreSync(serverDataJsonPath("signalCrdt"))
  const record = store[signalId]
  return {
    enabled: isSignalCrdtEnabled(),
    exists: Boolean(record),
    updateCount: record?.update_count ?? 0,
    tailRows: record?.updates?.length ?? 0,
    contributors: record ? readContributors(record).length : 0,
  }
}
