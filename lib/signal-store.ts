/**
 * Signal store.
 *
 * JSON sidecar fallback (local dev / tests): serialized per-file
 * read-modify-write, atomic temp+rename replacement, and strict parsing so a
 * corrupt file is never silently overwritten with `{}`.
 *
 * Postgres backend (when DATABASE_URL is configured): compare-and-swap on the
 * `version` column with `UPDATE ... WHERE id = $1 AND version = $expected`.
 *
 * Every Signal carries:
 * - `version`: monotonic integer, bumped on every mutation and used by ETag /
 *   If-Match / parent_version guards.
 * - `vector_clock`: JSON object mapping writer identity -> counter, merged on
 *   every mutation for causal ordering.
 */
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { nanoid } from "nanoid"
import { serverDataJsonPath } from "@/lib/server-data-paths"
import {
  SignalEditError,
  SignalStoreCorruptionError,
  VersionConflictError,
  advanceVectorClock,
  hotScore,
  isPostgresSignalStoreEnabled,
  normalizeReply,
  normalizeSignal,
  type CreateReplyInput,
  type CreateSignalInput,
  type Signal,
  type SignalReply,
  type SignalVersion,
} from "@/lib/signal-store-core"
import { recordSignalVersionConflict } from "@/lib/signal-version-metrics"

export * from "@/lib/signal-store-core"

type SignalsStore = Record<string, Signal>
type SignalRepliesStore = Record<string, SignalReply>
type SignalVersionsStore = Record<string, SignalVersion>

// ── JSON sidecar primitives ────────────────────────────────────────────────

const fileLocks = new Map<string, Promise<void>>()

/**
 * Serializes read-modify-write cycles for one file within this process. Two
 * concurrent requests can no longer both read the same snapshot and overwrite
 * each other's changes.
 */
async function withFileLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
  const previous = fileLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => gate)
  fileLocks.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (fileLocks.get(key) === tail) fileLocks.delete(key)
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error
}

async function readJsonStore<T extends object>(filePath: string): Promise<T> {
  try {
    const raw = await readFile(filePath, "utf8")
    if (!raw.trim()) return {} as T
    try {
      return JSON.parse(raw) as T
    } catch (error) {
      throw new SignalStoreCorruptionError(filePath, error)
    }
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return {} as T
    throw error
  }
}

async function writeJsonStore<T extends object>(filePath: string, data: T): Promise<void> {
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

async function readSignals(): Promise<SignalsStore> {
  const raw = await readJsonStore<Record<string, Partial<Signal> & Record<string, unknown>>>(
    serverDataJsonPath("signals"),
  )
  const out: SignalsStore = {}
  for (const [id, rawSignal] of Object.entries(raw)) {
    if (!rawSignal || typeof rawSignal !== "object") continue
    const normalized = normalizeSignal({ ...rawSignal, id: rawSignal.id ?? id })
    out[normalized.id] = normalized
  }
  return out
}

async function readReplies(): Promise<SignalRepliesStore> {
  const raw = await readJsonStore<
    Record<string, Partial<SignalReply> & Record<string, unknown>>
  >(serverDataJsonPath("signalReplies"))
  const out: SignalRepliesStore = {}
  for (const [id, rawReply] of Object.entries(raw)) {
    if (!rawReply || typeof rawReply !== "object") continue
    const normalized = normalizeReply({ ...rawReply, id: rawReply.id ?? id })
    out[normalized.id] = normalized
  }
  return out
}

async function readSignalVersions(): Promise<SignalVersionsStore> {
  return readJsonStore<SignalVersionsStore>(serverDataJsonPath("signalVersions"))
}

async function appendSignalVersionSnapshot(snapshot: SignalVersion): Promise<void> {
  const filePath = serverDataJsonPath("signalVersions")
  await withFileLock(filePath, async () => {
    const store = await readSignalVersions()
    store[snapshot.id] = snapshot
    await writeJsonStore(filePath, store)
  })
}

// ── Read APIs ───────────────────────────────────────────────────────────────

export async function getSignals(
  channel?: string,
  sort: "hot" | "new" | "top" = "hot",
): Promise<Signal[]> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgGetSignals } = await import("@/lib/signal-store-postgres")
    return pgGetSignals(channel, sort)
  }
  const store = await readSignals()
  let items = Object.values(store)
  if (channel && channel !== "all") {
    items = items.filter((s) => s.channel === channel)
  }
  if (sort === "new") {
    items.sort((a, b) => b.created_at - a.created_at)
  } else if (sort === "top") {
    items.sort((a, b) => b.upvotes.length - a.upvotes.length)
  } else {
    items.sort((a, b) => hotScore(b) - hotScore(a))
  }
  return items
}

export async function getSignal(id: string): Promise<Signal | null> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgGetSignal } = await import("@/lib/signal-store-postgres")
    return pgGetSignal(id)
  }
  const store = await readSignals()
  return store[id] ?? null
}

export async function getReplies(signal_id: string): Promise<SignalReply[]> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgGetReplies } = await import("@/lib/signal-store-postgres")
    return pgGetReplies(signal_id)
  }
  const store = await readReplies()
  return Object.values(store)
    .filter((r) => r.signal_id === signal_id)
    .sort((a, b) => a.created_at - b.created_at)
}

export async function getSignalVersionHistory(signal_id: string): Promise<SignalVersion[]> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgGetSignalVersionHistory } = await import("@/lib/signal-store-postgres")
    return pgGetSignalVersionHistory(signal_id)
  }
  const store = await readSignalVersions()
  return Object.values(store)
    .filter((v) => v.signal_id === signal_id)
    .sort((a, b) => a.version - b.version)
}

export async function getSignalChannelStats(
  worldNames: Record<string, string>,
): Promise<Array<{ id: string; label: string; count: number }>> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgGetSignalChannelStats } = await import("@/lib/signal-store-postgres")
    return pgGetSignalChannelStats(worldNames)
  }
  const store = await readSignals()
  const counts: Record<string, number> = {}
  for (const s of Object.values(store)) {
    counts[s.channel] = (counts[s.channel] ?? 0) + 1
  }
  const total = Object.values(store).length

  const channels: Array<{ id: string; label: string; count: number }> = [
    { id: "all", label: "All signals", count: total },
    { id: "showcase", label: "NFT showcase", count: counts["showcase"] ?? 0 },
    { id: "general", label: "General", count: counts["general"] ?? 0 },
  ]
  for (const [id, label] of Object.entries(worldNames)) {
    channels.push({ id, label, count: counts[id] ?? 0 })
  }
  return channels
}

// ── Mutations ───────────────────────────────────────────────────────────────

export async function createSignal(data: CreateSignalInput): Promise<Signal> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgCreateSignal } = await import("@/lib/signal-store-postgres")
    return pgCreateSignal(data)
  }
  const filePath = serverDataJsonPath("signals")
  return withFileLock(filePath, async () => {
    const store = await readSignals()
    const now = Date.now()
    const signal = normalizeSignal({
      ...data,
      id: nanoid(10),
      created_at: now,
      version: data.version ?? 1,
      updated_at: data.updated_at ?? now,
      vector_clock:
        data.vector_clock ?? advanceVectorClock(undefined, data.author_wallet || "server"),
    })
    store[signal.id] = signal
    await writeJsonStore(filePath, store)
    return signal
  })
}

/**
 * Toggle a wallet's upvote.
 *
 * JSON fallback: serialized under the file lock. Postgres: CAS retry loop
 * guarded by `UPDATE ... WHERE id = ? AND version = ?`. When the caller passes
 * `expectedVersion`, a stale view produces a VersionConflictError (409) rather
 * than clobbering newer state.
 */
export async function upvoteSignal(
  id: string,
  wallet: string,
  expectedVersion?: number,
): Promise<Signal> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgUpvoteSignal } = await import("@/lib/signal-store-postgres")
    return pgUpvoteSignal(id, wallet, expectedVersion)
  }
  const filePath = serverDataJsonPath("signals")
  return withFileLock(filePath, async () => {
    const store = await readSignals()
    const signal = store[id]
    if (!signal) throw new Error("Signal not found")
    if (expectedVersion !== undefined && signal.version !== expectedVersion) {
      recordSignalVersionConflict("upvote")
      throw new VersionConflictError(signal.version)
    }
    const idx = signal.upvotes.indexOf(wallet)
    if (idx === -1) {
      signal.upvotes.push(wallet)
    } else {
      signal.upvotes.splice(idx, 1)
    }
    const updated = normalizeSignal({
      ...signal,
      version: signal.version + 1,
      updated_at: Date.now(),
      vector_clock: advanceVectorClock(signal.vector_clock, wallet),
    })
    store[id] = updated
    await writeJsonStore(filePath, store)
    return updated
  })
}

/**
 * Append a reply. When `expectedParentVersion` is given the append is refused
 * unless the parent signal is still at that version. The check and insert are
 * serialized together (and in Postgres run in one transaction with a row lock)
 * so the signal cannot move between the test and the write.
 */
export async function createReply(
  data: CreateReplyInput,
  expectedParentVersion?: number,
): Promise<SignalReply> {
  if (isPostgresSignalStoreEnabled()) {
    const { pgCreateReply } = await import("@/lib/signal-store-postgres")
    return pgCreateReply(data, expectedParentVersion)
  }
  const signalsPath = serverDataJsonPath("signals")
  const repliesPath = serverDataJsonPath("signalReplies")
  // Always lock signals before replies so concurrent edit/upvote/reply calls
  // observe a consistent lock order.
  return withFileLock(signalsPath, () =>
    withFileLock(repliesPath, async () => {
      const signals = await readSignals()
      const parent = signals[data.signal_id]
      if (!parent) throw new Error("Signal not found")
      if (expectedParentVersion !== undefined && parent.version !== expectedParentVersion) {
        recordSignalVersionConflict("reply")
        throw new VersionConflictError(parent.version)
      }

      const replies = await readReplies()
      const reply = normalizeReply({
        ...data,
        id: nanoid(10),
        created_at: Date.now(),
        parent_version: expectedParentVersion ?? data.parent_version,
        vector_clock:
          data.vector_clock ?? advanceVectorClock(undefined, data.author_wallet || "server"),
      })
      replies[reply.id] = reply
      await writeJsonStore(repliesPath, replies)
      return reply
    }),
  )
}

/**
 * Snapshots the signal's current title/body as the next version, then applies
 * the edit under a compare-and-swap guard. Only the author may edit.
 */
export async function editSignal(
  signal_id: string,
  wallet: string,
  patch: { title?: string; body?: string },
  expectedVersion?: number,
): Promise<{ signal: Signal; version: SignalVersion }> {
  if (
    expectedVersion !== undefined &&
    (!Number.isInteger(expectedVersion) || expectedVersion < 1)
  ) {
    throw new SignalEditError("VALIDATION_FAILED", "A valid signal version is required")
  }
  const title = patch.title?.trim()
  const body = patch.body?.trim()
  if (!title && !body) throw new SignalEditError("VALIDATION_FAILED", "Nothing to edit")
  if (title !== undefined && title.length === 0) {
    throw new SignalEditError("VALIDATION_FAILED", "title cannot be empty")
  }
  if (body !== undefined && body.length === 0) {
    throw new SignalEditError("VALIDATION_FAILED", "body cannot be empty")
  }

  if (isPostgresSignalStoreEnabled()) {
    const { pgEditSignal } = await import("@/lib/signal-store-postgres")
    return pgEditSignal(signal_id, wallet, patch, expectedVersion)
  }

  const filePath = serverDataJsonPath("signals")
  return withFileLock(filePath, async () => {
    const store = await readSignals()
    const row = store[signal_id]
    if (!row) throw new SignalEditError("NOT_FOUND", "Signal not found")
    if (row.author_wallet !== wallet) {
      throw new SignalEditError("FORBIDDEN", "Only the author can edit this signal")
    }
    const currentVersion = expectedVersion ?? row.version
    if (row.version !== currentVersion) {
      recordSignalVersionConflict("edit")
      throw new SignalEditError(
        "CONFLICT",
        "Signal changed; reload before editing again",
        row.version,
      )
    }

    const nextVersion = currentVersion + 1
    const now = Date.now()
    const version: SignalVersion = {
      id: nanoid(10),
      signal_id,
      version: nextVersion,
      title: row.title,
      body: row.body,
      edited_by: wallet,
      edited_at: now,
    }

    const updated = normalizeSignal({
      ...row,
      title: title ?? row.title,
      body: body ?? row.body,
      version: nextVersion,
      updated_at: now,
      vector_clock: advanceVectorClock(row.vector_clock, wallet),
    })
    store[signal_id] = updated
    await writeJsonStore(filePath, store)
    await appendSignalVersionSnapshot(version)
    return { signal: updated, version }
  })
}
