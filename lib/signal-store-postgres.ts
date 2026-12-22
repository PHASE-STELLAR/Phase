/**
 * Postgres backend for the signal store.
 *
 * Every mutation is a compare-and-swap:
 *   UPDATE signals SET ..., version = version + 1
 *    WHERE id = $1 AND version = $expected
 * If the guard matches zero rows the caller gets a conflict (or the internal
 * upvote loop re-reads and retries), so two concurrent writers can never both
 * commit against the same version.
 *
 * The JSON sidecar remains available as a local fallback when DATABASE_URL is
 * unset; `scripts/migrate-signals-to-postgres.ts` moves existing JSON records
 * into these tables.
 */
import { Pool, type PoolClient } from "pg"
import { nanoid } from "nanoid"
import {
  MAX_CAS_ATTEMPTS,
  SignalEditError,
  SignalStoreCorruptionError,
  VersionConflictError,
  advanceVectorClock,
  hotScore,
  normalizeReply,
  normalizeSignal,
  normalizeVectorClock,
  type CreateReplyInput,
  type CreateSignalInput,
  type Signal,
  type SignalReply,
  type SignalVersion,
} from "@/lib/signal-store-core"
import { SIGNAL_STORE_POSTGRES_SCHEMA } from "@/lib/signal-store-postgres-schema"
import {
  recordSignalVersionConflict,
} from "@/lib/signal-version-metrics"

type PgSignalRow = {
  id: string
  author_wallet: string
  author_display: string
  channel: string
  title: string
  body: string
  nft_token_id: number | null
  nft_collection_id: number | null
  nft_name: string | null
  nft_image: string | null
  upvotes: unknown
  created_at: string | number
  updated_at: string | number
  signature: string
  version: number
  vector_clock: unknown
}

type PgReplyRow = {
  id: string
  signal_id: string
  author_wallet: string
  author_display: string
  body: string
  upvotes: unknown
  parent_version: number | null
  vector_clock: unknown
  created_at: string | number
  signature: string
}

type PgVersionRow = {
  id: string
  signal_id: string
  version: number
  title: string
  body: string
  edited_by: string
  edited_at: string | number
}

let pool: Pool | null = null
let schemaReady: Promise<void> | null = null

export function getSignalPgPool(): Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL?.trim()
    if (!connectionString) {
      throw new Error("DATABASE_URL is required for the Postgres signal store")
    }
    pool = new Pool({
      connectionString,
      max: Number(process.env.SIGNAL_PG_POOL_MAX ?? 10),
      idleTimeoutMillis: 10_000,
    })
  }
  return pool
}

/** Drops the cached pool. Intended for tests that change DATABASE_URL. */
export async function resetSignalPgPoolForTests(): Promise<void> {
  if (pool) {
    const current = pool
    pool = null
    schemaReady = null
    await current.end().catch(() => {})
  }
}

export async function ensureSignalPostgresSchema(client?: PoolClient): Promise<void> {
  if (client) {
    await client.query(SIGNAL_STORE_POSTGRES_SCHEMA)
    return
  }
  if (!schemaReady) {
    schemaReady = getSignalPgPool()
      .query(SIGNAL_STORE_POSTGRES_SCHEMA)
      .then(() => undefined)
      .catch((error) => {
        schemaReady = null
        throw error
      })
  }
  await schemaReady
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T
    } catch {
      return fallback
    }
  }
  return value as T
}

function toNumber(value: string | number | null | undefined, fallback = 0): number {
  if (typeof value === "number") return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  return fallback
}

function rowToSignal(row: PgSignalRow): Signal {
  const signal: Signal = {
    id: row.id,
    version: Number(row.version),
    vector_clock: normalizeVectorClock(parseJson(row.vector_clock, {})),
    updated_at: toNumber(row.updated_at, toNumber(row.created_at)),
    author_wallet: row.author_wallet,
    author_display: row.author_display,
    channel: row.channel,
    title: row.title,
    body: row.body,
    upvotes: parseJson<string[]>(row.upvotes, []),
    created_at: toNumber(row.created_at),
    signature: row.signature,
  }
  if (row.nft_token_id !== null && row.nft_token_id !== undefined) signal.nft_token_id = Number(row.nft_token_id)
  if (row.nft_collection_id !== null && row.nft_collection_id !== undefined) {
    signal.nft_collection_id = Number(row.nft_collection_id)
  }
  if (row.nft_name !== null && row.nft_name !== undefined) signal.nft_name = row.nft_name
  if (row.nft_image !== null && row.nft_image !== undefined) signal.nft_image = row.nft_image
  return normalizeSignal(signal as unknown as Partial<Signal> & Record<string, unknown>)
}

function rowToReply(row: PgReplyRow): SignalReply {
  return normalizeReply({
    id: row.id,
    signal_id: row.signal_id,
    author_wallet: row.author_wallet,
    author_display: row.author_display,
    body: row.body,
    upvotes: parseJson<string[]>(row.upvotes, []),
    parent_version: row.parent_version ?? undefined,
    vector_clock: normalizeVectorClock(parseJson(row.vector_clock, {})),
    created_at: toNumber(row.created_at),
    signature: row.signature,
  } as unknown as Partial<SignalReply> & Record<string, unknown>)
}

function rowToVersion(row: PgVersionRow): SignalVersion {
  return {
    id: row.id,
    signal_id: row.signal_id,
    version: Number(row.version),
    title: row.title,
    body: row.body,
    edited_by: row.edited_by,
    edited_at: toNumber(row.edited_at),
  }
}

async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  await ensureSignalPostgresSchema()
  const client = await getSignalPgPool().connect()
  try {
    await client.query("BEGIN")
    try {
      const result = await fn(client)
      await client.query("COMMIT")
      return result
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  } finally {
    client.release()
  }
}

async function selectSignalForUpdate(
  client: PoolClient,
  id: string,
): Promise<PgSignalRow | undefined> {
  const result = await client.query<PgSignalRow>(
    "SELECT * FROM signals WHERE id = $1 FOR UPDATE",
    [id],
  )
  return result.rows[0]
}

export async function pgGetSignals(
  channel?: string,
  sort: "hot" | "new" | "top" = "hot",
): Promise<Signal[]> {
  await ensureSignalPostgresSchema()
  const result = await getSignalPgPool().query<PgSignalRow>(
    "SELECT * FROM signals ORDER BY created_at DESC",
  )
  let items = result.rows.map(rowToSignal)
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

export async function pgGetSignal(id: string): Promise<Signal | null> {
  await ensureSignalPostgresSchema()
  const result = await getSignalPgPool().query<PgSignalRow>(
    "SELECT * FROM signals WHERE id = $1",
    [id],
  )
  return result.rows[0] ? rowToSignal(result.rows[0]) : null
}

export async function pgCreateSignal(data: CreateSignalInput): Promise<Signal> {
  await ensureSignalPostgresSchema()
  const id = nanoid(10)
  const now = Date.now()
  const created_at = now
  const version = 1
  const vector_clock = data.vector_clock ?? { [data.author_wallet || "server"]: 1 }
  const result = await getSignalPgPool().query<PgSignalRow>(
    `INSERT INTO signals (
       id, author_wallet, author_display, channel, title, body,
       nft_token_id, nft_collection_id, nft_name, nft_image,
       upvotes, created_at, updated_at, signature, version, vector_clock
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11::jsonb, $12, $13, $14, $15, $16::jsonb
     ) RETURNING *`,
    [
      id,
      data.author_wallet,
      data.author_display,
      data.channel,
      data.title,
      data.body,
      data.nft_token_id ?? null,
      data.nft_collection_id ?? null,
      data.nft_name ?? null,
      data.nft_image ?? null,
      JSON.stringify(data.upvotes ?? []),
      created_at,
      created_at,
      data.signature,
      version,
      JSON.stringify(vector_clock),
    ],
  )
  return rowToSignal(result.rows[0]!)
}

export async function pgUpvoteSignal(
  id: string,
  wallet: string,
  expectedVersion?: number,
): Promise<Signal> {
  await ensureSignalPostgresSchema()
  const poolClient = getSignalPgPool()
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const currentResult = await poolClient.query<PgSignalRow>(
      "SELECT * FROM signals WHERE id = $1",
      [id],
    )
    const row = currentResult.rows[0]
    if (!row) throw new Error("Signal not found")
    if (expectedVersion !== undefined && Number(row.version) !== expectedVersion) {
      recordSignalVersionConflict("upvote")
      throw new VersionConflictError(Number(row.version))
    }

    const upvotes = parseJson<string[]>(row.upvotes, [])
    const idx = upvotes.indexOf(wallet)
    if (idx === -1) upvotes.push(wallet)
    else upvotes.splice(idx, 1)

    const nextVersion = Number(row.version) + 1
    const now = Date.now()
    const clock = advanceVectorClock(
      normalizeVectorClock(parseJson(row.vector_clock, {})),
      wallet,
    )
    const updated = await poolClient.query<PgSignalRow>(
      `UPDATE signals
          SET upvotes = $2::jsonb,
              version = $3,
              updated_at = $4,
              vector_clock = $5::jsonb
        WHERE id = $1 AND version = $6
        RETURNING *`,
      [id, JSON.stringify(upvotes), nextVersion, now, JSON.stringify(clock), Number(row.version)],
    )
    if (updated.rowCount === 1) return rowToSignal(updated.rows[0]!)
    recordSignalVersionConflict("upvote", { retried: true })
  }
  const currentResult = await poolClient.query<PgSignalRow>(
    "SELECT version FROM signals WHERE id = $1",
    [id],
  )
  throw new VersionConflictError(
    currentResult.rows[0] ? Number(currentResult.rows[0].version) : 0,
  )
}

export async function pgGetReplies(signal_id: string): Promise<SignalReply[]> {
  await ensureSignalPostgresSchema()
  const result = await getSignalPgPool().query<PgReplyRow>(
    "SELECT * FROM signal_replies WHERE signal_id = $1 ORDER BY created_at ASC",
    [signal_id],
  )
  return result.rows.map(rowToReply)
}

export async function pgCreateReply(
  data: CreateReplyInput,
  expectedParentVersion?: number,
): Promise<SignalReply> {
  return withTransaction(async (client) => {
    const parentResult = await client.query<PgSignalRow>(
      "SELECT * FROM signals WHERE id = $1 FOR SHARE",
      [data.signal_id],
    )
    const parent = parentResult.rows[0]
    if (!parent) throw new Error("Signal not found")
    if (
      expectedParentVersion !== undefined &&
      Number(parent.version) !== expectedParentVersion
    ) {
      recordSignalVersionConflict("reply")
      throw new VersionConflictError(Number(parent.version))
    }

    const reply: SignalReply = {
      ...data,
      id: nanoid(10),
      created_at: Date.now(),
    }
    const result = await client.query<PgReplyRow>(
      `INSERT INTO signal_replies (
         id, signal_id, author_wallet, author_display, body,
         upvotes, parent_version, vector_clock, created_at, signature
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10)
       RETURNING *`,
      [
        reply.id,
        reply.signal_id,
        reply.author_wallet,
        reply.author_display,
        reply.body,
        JSON.stringify(reply.upvotes ?? []),
        expectedParentVersion ?? reply.parent_version ?? null,
        JSON.stringify(
          reply.vector_clock ?? advanceVectorClock(undefined, data.author_wallet),
        ),
        reply.created_at,
        reply.signature,
      ],
    )
    return rowToReply(result.rows[0]!)
  })
}

export async function pgEditSignal(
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
  if (!title && !body) {
    throw new SignalEditError("VALIDATION_FAILED", "Nothing to edit")
  }
  if (title !== undefined && title.length === 0) {
    throw new SignalEditError("VALIDATION_FAILED", "title cannot be empty")
  }
  if (body !== undefined && body.length === 0) {
    throw new SignalEditError("VALIDATION_FAILED", "body cannot be empty")
  }

  return withTransaction(async (client) => {
    const row = await selectSignalForUpdate(client, signal_id)
    if (!row) throw new SignalEditError("NOT_FOUND", "Signal not found")
    if (row.author_wallet !== wallet) {
      throw new SignalEditError("FORBIDDEN", "Only the author can edit this signal")
    }
    const currentVersion = expectedVersion ?? Number(row.version)
    if (Number(row.version) !== currentVersion) {
      recordSignalVersionConflict("edit")
      throw new SignalEditError(
        "CONFLICT",
        "Signal changed; reload before editing again",
        Number(row.version),
      )
    }

    const nextVersion = currentVersion + 1
    const now = Date.now()
    const clock = advanceVectorClock(
      normalizeVectorClock(parseJson(row.vector_clock, {})),
      wallet,
    )

    const version: SignalVersion = {
      id: nanoid(10),
      signal_id,
      version: nextVersion,
      title: row.title,
      body: row.body,
      edited_by: wallet,
      edited_at: now,
    }
    await client.query(
      `INSERT INTO signal_versions (id, signal_id, version, title, body, edited_by, edited_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (signal_id, version) DO NOTHING`,
      [version.id, version.signal_id, version.version, version.title, version.body, version.edited_by, version.edited_at],
    )

    const updated = await client.query<PgSignalRow>(
      `UPDATE signals
          SET title = COALESCE($2, title),
              body = COALESCE($3, body),
              version = $4,
              updated_at = $5,
              vector_clock = $6::jsonb
        WHERE id = $1 AND version = $7
        RETURNING *`,
      [
        signal_id,
        title ?? null,
        body ?? null,
        nextVersion,
        now,
        JSON.stringify(clock),
        currentVersion,
      ],
    )
    if (updated.rowCount !== 1) {
      recordSignalVersionConflict("edit", { retried: true })
      throw new SignalEditError(
        "CONFLICT",
        "Signal changed; reload before editing again",
        currentVersion,
      )
    }
    return { signal: rowToSignal(updated.rows[0]!), version }
  })
}

export async function pgGetSignalVersionHistory(signal_id: string): Promise<SignalVersion[]> {
  await ensureSignalPostgresSchema()
  const result = await getSignalPgPool().query<PgVersionRow>(
    "SELECT * FROM signal_versions WHERE signal_id = $1 ORDER BY version ASC",
    [signal_id],
  )
  return result.rows.map(rowToVersion)
}

export async function pgGetSignalChannelStats(
  worldNames: Record<string, string>,
): Promise<Array<{ id: string; label: string; count: number }>> {
  await ensureSignalPostgresSchema()
  const result = await getSignalPgPool().query<{ channel: string; n: string }>(
    "SELECT channel, COUNT(*) AS n FROM signals GROUP BY channel",
  )
  const counts: Record<string, number> = {}
  let total = 0
  for (const row of result.rows) {
    const n = Number(row.n)
    counts[row.channel] = n
    total += n
  }
  const channels: Array<{ id: string; label: string; count: number }> = [
    { id: "all", label: "All signals", count: total },
    { id: "showcase", label: "NFT showcase", count: counts.showcase ?? 0 },
    { id: "general", label: "General", count: counts.general ?? 0 },
  ]
  for (const [id, label] of Object.entries(worldNames)) {
    channels.push({ id, label, count: counts[id] ?? 0 })
  }
  return channels
}

/** Test helper: delete all rows in FK-safe order. */
export async function resetSignalPostgresForTests(): Promise<void> {
  await ensureSignalPostgresSchema()
  await getSignalPgPool().query(
    "TRUNCATE signal_crdt_updates, signal_crdt_docs, signal_versions, signal_replies, signals CASCADE",
  )
}

export { SignalStoreCorruptionError }
