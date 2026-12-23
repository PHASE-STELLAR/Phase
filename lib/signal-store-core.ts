/**
 * Shared signal-store types, errors, and pure helpers.
 *
 * Kept separate from `lib/signal-store.ts` so the Postgres backend can import
 * them without creating a runtime cycle with the JSON fallback module.
 */

export type VectorClock = Record<string, number>

export type Signal = {
  id: string
  version: number
  vector_clock: VectorClock
  updated_at: number
  author_wallet: string
  author_display: string
  channel: "general" | "showcase" | string
  title: string
  body: string
  nft_token_id?: number
  nft_collection_id?: number
  nft_name?: string
  nft_image?: string
  upvotes: string[]
  created_at: number
  signature: string
}

export type SignalReply = {
  id: string
  signal_id: string
  author_wallet: string
  author_display: string
  body: string
  upvotes: string[]
  parent_version?: number
  vector_clock?: VectorClock
  created_at: number
  signature: string
}

export type SignalVersion = {
  id: string
  signal_id: string
  version: number
  title: string
  body: string
  edited_by: string
  edited_at: number
}

export type CreateSignalInput = Omit<
  Signal,
  "id" | "created_at" | "version" | "updated_at" | "vector_clock"
> & {
  version?: number
  updated_at?: number
  vector_clock?: VectorClock
}

export type CreateReplyInput = Omit<SignalReply, "id" | "created_at">

/**
 * Thrown when a caller's expected_version is behind the stored version. Every
 * mutating entry point that takes an expected version reports a mismatch this
 * way so the API can answer 409 instead of silently discarding the caller's
 * write.
 */
export class VersionConflictError extends Error {
  readonly currentVersion: number

  constructor(currentVersion: number) {
    super("Signal version conflict")
    this.name = "VersionConflictError"
    this.currentVersion = currentVersion
  }
}

export class SignalEditError extends Error {
  readonly code: "FLAG_DISABLED" | "NOT_FOUND" | "FORBIDDEN" | "VALIDATION_FAILED" | "CONFLICT"
  readonly currentVersion?: number

  constructor(
    code: SignalEditError["code"],
    message: string,
    currentVersion?: number,
  ) {
    super(message)
    this.name = "SignalEditError"
    this.code = code
    this.currentVersion = currentVersion
  }
}

export class SignalStoreCorruptionError extends Error {
  readonly filePath: string

  constructor(filePath: string, cause?: unknown) {
    super(`Signal store is corrupt or unreadable: ${filePath}`)
    this.name = "SignalStoreCorruptionError"
    this.filePath = filePath
    this.cause = cause
  }
}

/** ETag form of a signal version, e.g. `"7"`. */
export function signalETag(version: number): string {
  return `"${version}"`
}

/** Parses an If-Match / ETag value. Returns null when present but malformed. */
export function parseVersionHeader(raw: string): number | null {
  const trimmed = raw.trim()
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed
  const parsed = Number(unquoted)
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null
}

export function normalizeVectorClock(value: unknown): VectorClock {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const out: VectorClock = {}
  for (const [actor, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === "number" && Number.isFinite(count) && count >= 0) {
      out[actor] = Math.floor(count)
    }
  }
  return out
}

export function mergeVectorClocks(...clocks: Array<VectorClock | undefined>): VectorClock {
  const out: VectorClock = {}
  for (const clock of clocks) {
    if (!clock) continue
    for (const [actor, count] of Object.entries(clock)) {
      if (typeof count !== "number" || !Number.isFinite(count) || count < 0) continue
      out[actor] = Math.max(out[actor] ?? 0, Math.floor(count))
    }
  }
  return out
}

/** Advances the actor's local counter: standard vector-clock increment. */
export function advanceVectorClock(clock: VectorClock | undefined, actor: string): VectorClock {
  const merged = mergeVectorClocks(clock)
  const key = actor.trim() || "server"
  merged[key] = (merged[key] ?? 0) + 1
  return merged
}

export function normalizeSignal(raw: Partial<Signal> & Record<string, unknown>): Signal {
  const created_at = typeof raw.created_at === "number" ? raw.created_at : Date.now()
  const version =
    typeof raw.version === "number" && Number.isInteger(raw.version) && raw.version >= 1
      ? raw.version
      : 1
  const vector_clock = normalizeVectorClock(raw.vector_clock)
  return {
    ...(raw as Signal),
    version,
    vector_clock,
    updated_at: typeof raw.updated_at === "number" ? raw.updated_at : created_at,
    upvotes: Array.isArray(raw.upvotes) ? raw.upvotes : [],
  }
}

export function normalizeReply(raw: Partial<SignalReply> & Record<string, unknown>): SignalReply {
  return {
    ...(raw as SignalReply),
    upvotes: Array.isArray(raw.upvotes) ? raw.upvotes : [],
    vector_clock:
      raw.vector_clock === undefined ? undefined : normalizeVectorClock(raw.vector_clock),
  }
}

/** hot = upvotes + recency weighted (upvotes * 3 + created_at/1000) */
export function hotScore(s: Signal): number {
  return s.upvotes.length * 3 + s.created_at / 1000
}

/**
 * When DATABASE_URL is configured the signal store uses Postgres. Tests and
 * local development without a database keep using the JSON sidecar.
 * `SIGNAL_STORE_BACKEND=json` forces the JSON fallback even if DATABASE_URL is
 * inherited from the shell.
 */
export function isPostgresSignalStoreEnabled(): boolean {
  const backend = process.env.SIGNAL_STORE_BACKEND?.trim().toLowerCase()
  if (backend === "json") return false
  if (backend === "postgres") return true
  return Boolean(process.env.DATABASE_URL?.trim())
}

/** Bounded retries for optimistic CAS loops (covers 50 concurrent writers). */
export const MAX_CAS_ATTEMPTS = 64
