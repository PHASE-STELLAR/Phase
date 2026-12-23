/**
 * Postgres persistence for the Yjs CRDT collaborative lore draft.
 *
 * Merges run inside a transaction serialized per signal with
 * `pg_advisory_xact_lock`, so two serverless instances cannot interleave
 * read-fold-write. The draft rows never touch `signals`; promotion to committed
 * lore goes through the CAS path in `lib/signal-store-postgres.ts`.
 */
import * as Y from "yjs"
import type { PoolClient } from "pg"
import { nanoid } from "nanoid"
import { ensureSignalPostgresSchema, getSignalPgPool } from "@/lib/signal-store-postgres"
import {
  SignalCrdtError,
  type MergeSignalLoreResult,
  type SignalLoreContributor,
  type SignalLoreDraft,
} from "@/lib/signal-crdt-store"
import {
  createSignalLoreDoc,
  decodeSignalLoreUpdate,
  editSignalLoreField,
  encodeSignalLoreBytes,
  encodeSignalLoreStateVector,
  readSignalLore,
  seedSignalLore,
  signalLoreIsUpToDate,
  type SignalLoreSnapshot,
  type SignalLoreUpdate,
} from "@/lib/signal-crdt"
import { recordSignalCrdtMerge } from "@/lib/signal-version-metrics"

const COMPACT_AFTER_UPDATES = 64

type PgCrdtDocRow = {
  signal_id: string
  snapshot_b64: string
  state_vector_b64: string
  update_count: number
  created_at: string | number
  updated_at: string | number
}

function toNumber(value: string | number): number {
  return typeof value === "number" ? value : Number(value) || 0
}

function normalizeDocRow(row: PgCrdtDocRow): PgCrdtDocRow {
  return {
    ...row,
    update_count: Number(row.update_count),
    created_at: toNumber(row.created_at),
    updated_at: toNumber(row.updated_at),
  }
}

async function withCrdtTransaction<T>(
  signalId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  await ensureSignalPostgresSchema()
  const client = await getSignalPgPool().connect()
  try {
    await client.query("BEGIN")
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [
      `signal-crdt:${signalId}`,
    ])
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

async function ensureDocRow(
  client: PoolClient,
  signalId: string,
  now: number,
): Promise<{ row: PgCrdtDocRow; created: boolean }> {
  const existing = await client.query<PgCrdtDocRow>(
    "SELECT * FROM signal_crdt_docs WHERE signal_id = $1",
    [signalId],
  )
  if (existing.rows[0]) {
    return { row: normalizeDocRow(existing.rows[0]), created: false }
  }

  const signalResult = await client.query<{ title: string; body: string }>(
    "SELECT title, body FROM signals WHERE id = $1",
    [signalId],
  )
  if (!signalResult.rows[0]) {
    throw new SignalCrdtError("NOT_FOUND", "Signal not found")
  }
  const doc = createSignalLoreDoc()
  seedSignalLore(doc, {
    title: signalResult.rows[0].title,
    body: signalResult.rows[0].body,
  })
  const inserted = await client.query<PgCrdtDocRow>(
    `INSERT INTO signal_crdt_docs
       (signal_id, snapshot_b64, state_vector_b64, update_count, created_at, updated_at)
     VALUES ($1, $2, $3, 0, $4, $5)
     RETURNING *`,
    [
      signalId,
      encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc)),
      encodeSignalLoreStateVector(doc),
      now,
      now,
    ],
  )
  return { row: normalizeDocRow(inserted.rows[0]!), created: true }
}

function loadDoc(row: PgCrdtDocRow): Y.Doc {
  const doc = new Y.Doc()
  Y.applyUpdate(doc, decodeSignalLoreUpdate(row.snapshot_b64))
  return doc
}

async function readContributors(
  client: PoolClient,
  signalId: string,
): Promise<SignalLoreContributor[]> {
  const result = await client.query<{
    wallet: string
    updates: string
    last_seen_at: string
  }>(
    `SELECT author_wallet AS wallet,
            COUNT(*) AS updates,
            MAX(created_at) AS last_seen_at
       FROM signal_crdt_updates
      WHERE signal_id = $1
      GROUP BY author_wallet
      ORDER BY last_seen_at ASC
      LIMIT 50`,
    [signalId],
  )
  return result.rows.map((row) => ({
    wallet: row.wallet,
    updates: Number(row.updates),
    last_seen_at: toNumber(row.last_seen_at),
  }))
}

async function toDraft(
  client: PoolClient,
  signalId: string,
  row: PgCrdtDocRow,
  doc: Y.Doc,
  sinceStateVector?: SignalLoreUpdate,
): Promise<SignalLoreDraft> {
  const diff = sinceStateVector
    ? Y.encodeStateAsUpdate(doc, decodeSignalLoreUpdate(sinceStateVector))
    : Y.encodeStateAsUpdate(doc)
  return {
    signalId,
    snapshot: readSignalLore(doc),
    update: encodeSignalLoreBytes(diff),
    stateVector: encodeSignalLoreStateVector(doc),
    updateCount: row.update_count,
    contributors: await readContributors(client, signalId),
    updatedAt: Number(row.updated_at),
  }
}

export async function pgReadSignalLoreDraft(
  signalId: string,
  sinceStateVector?: SignalLoreUpdate,
): Promise<SignalLoreDraft> {
  return withCrdtTransaction(signalId, async (client) => {
    const { row } = await ensureDocRow(client, signalId, Date.now())
    const doc = loadDoc(row)
    return toDraft(client, signalId, row, doc, sinceStateVector)
  })
}

export async function pgMergeSignalLoreUpdate(
  signalId: string,
  update: SignalLoreUpdate,
  authorWallet: string,
  bytes: Uint8Array,
  opts: { sinceStateVector?: SignalLoreUpdate; [key: string]: unknown } = {},
): Promise<MergeSignalLoreResult> {
  const result = await withCrdtTransaction(signalId, async (client) => {
    const now = Date.now()
    const { row } = await ensureDocRow(client, signalId, now)
    const doc = loadDoc(row)

    const concurrent = !signalLoreIsUpToDate(doc, bytes)
    Y.applyUpdate(doc, bytes)
    const updateCount = row.update_count + 1

    const updated = await client.query<PgCrdtDocRow>(
      `UPDATE signal_crdt_docs
          SET snapshot_b64 = $2,
              state_vector_b64 = $3,
              update_count = $4,
              updated_at = $5
        WHERE signal_id = $1
        RETURNING *`,
      [
        signalId,
        encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc)),
        encodeSignalLoreStateVector(doc),
        updateCount,
        now,
      ],
    )

    await client.query(
      `INSERT INTO signal_crdt_updates (id, signal_id, update_b64, author_wallet, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [nanoid(12), signalId, update, authorWallet, now],
    )

    const tail = await client.query<{ n: string }>(
      "SELECT COUNT(*) AS n FROM signal_crdt_updates WHERE signal_id = $1",
      [signalId],
    )
    if (Number(tail.rows[0]?.n ?? 0) > COMPACT_AFTER_UPDATES) {
      await client.query("DELETE FROM signal_crdt_updates WHERE signal_id = $1", [signalId])
    }

    const nextRow = normalizeDocRow(updated.rows[0]!)
    const draft = await toDraft(client, signalId, nextRow, doc, opts.sinceStateVector)
    return { draft, concurrent }
  })
  recordSignalCrdtMerge(result.concurrent)
  return result
}

export async function pgSyncSignalLoreDraftToCommitted(
  signalId: string,
  snapshot?: Partial<SignalLoreSnapshot>,
): Promise<void> {
  await withCrdtTransaction(signalId, async (client) => {
    const now = Date.now()
    const { row } = await ensureDocRow(client, signalId, now)
    let target = snapshot
    if (!target) {
      const signalResult = await client.query<{ title: string; body: string }>(
        "SELECT title, body FROM signals WHERE id = $1",
        [signalId],
      )
      if (!signalResult.rows[0]) throw new SignalCrdtError("NOT_FOUND", "Signal not found")
      target = signalResult.rows[0]
    }
    const doc = loadDoc(row)
    let changed = false
    if (typeof target.title === "string") {
      changed = editSignalLoreField(doc, "title", target.title) || changed
    }
    if (typeof target.body === "string") {
      changed = editSignalLoreField(doc, "body", target.body) || changed
    }
    if (!changed) return
    await client.query(
      `UPDATE signal_crdt_docs
          SET snapshot_b64 = $2,
              state_vector_b64 = $3,
              updated_at = $4
        WHERE signal_id = $1`,
      [
        signalId,
        encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc)),
        encodeSignalLoreStateVector(doc),
        now,
      ],
    )
  })
}

export async function pgResetSignalLoreDraft(signalId: string): Promise<void> {
  await withCrdtTransaction(signalId, async (client) => {
    await client.query("DELETE FROM signal_crdt_updates WHERE signal_id = $1", [signalId])
    await client.query("DELETE FROM signal_crdt_docs WHERE signal_id = $1", [signalId])
  })
}
