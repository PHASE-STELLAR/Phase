import { createHash, randomUUID } from "node:crypto"
import { Pool, type PoolClient } from "pg"

export type SignalDocument = {
  id: string
  author_wallet: string
  version: number
  vector_clock: Record<string, number>
  body: string
  updated_at: string
}

export type SignalHistoryEntry = {
  signal_id: string
  version: number
  body: string
  updated_at: string
}

export class SignalDocumentNotFoundError extends Error {
  constructor() {
    super("Signal not found")
    this.name = "SignalDocumentNotFoundError"
  }
}

export class SignalDocumentConflictError extends Error {
  readonly currentVersion: number

  constructor(currentVersion: number) {
    super("Signal version conflict")
    this.name = "SignalDocumentConflictError"
    this.currentVersion = currentVersion
  }
}

export class SignalDocumentForbiddenError extends Error {
  constructor() {
    super("Only the signal author may edit this document")
    this.name = "SignalDocumentForbiddenError"
  }
}

export class SignalReplyReplayError extends Error {
  constructor() {
    super("This signed reply has already been submitted")
    this.name = "SignalReplyReplayError"
  }
}

let pool: Pool | undefined

export function getSignalSpikePool(): Pool {
  if (!pool) {
    const connectionString = process.env.DATABASE_URL
    if (!connectionString) throw new Error("DATABASE_URL is required for the signal collaboration spike")
    pool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      options: "-c search_path=phase_signal_spike",
    })
  }
  return pool
}

function emitMetric(name: string, value: number, labels: Record<string, string> = {}): void {
  console.info(JSON.stringify({ metric: name, value, ...labels, timestamp: new Date().toISOString() }))
}

function asDocument(row: SignalDocument): SignalDocument {
  return {
    ...row,
    version: Number(row.version),
    vector_clock: typeof row.vector_clock === "string"
      ? JSON.parse(row.vector_clock) as Record<string, number>
      : row.vector_clock,
  }
}

export async function getSignalDocument(db: Pool, id: string): Promise<SignalDocument | null> {
  const result = await db.query<SignalDocument>(
    "SELECT id, author_wallet, version, vector_clock, body, updated_at FROM signals WHERE id = $1",
    [id],
  )
  return result.rows[0] ? asDocument(result.rows[0]) : null
}

export async function putSignalBody(
  db: Pool,
  id: string,
  body: string,
  expectedVersion: number,
  wallet: string,
): Promise<SignalDocument> {
  const startedAt = performance.now()
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    const current = await client.query<SignalDocument>(
      "SELECT id, author_wallet, version, vector_clock, body, updated_at FROM signals WHERE id = $1 FOR UPDATE",
      [id],
    )
    const row = current.rows[0]
    if (!row) throw new SignalDocumentNotFoundError()
    if (row.author_wallet !== wallet) throw new SignalDocumentForbiddenError()
    if (Number(row.version) !== expectedVersion) {
      throw new SignalDocumentConflictError(Number(row.version))
    }

    await client.query(
      `INSERT INTO signal_history (signal_id, version, body, updated_at)
       VALUES ($1, $2, $3, $4)`,
      [id, Number(row.version), row.body, row.updated_at],
    )
    const updated = await client.query<SignalDocument>(
      `UPDATE signals
       SET body = $1, version = version + 1, updated_at = now()
       WHERE id = $2 AND version = $3
        RETURNING id, author_wallet, version, vector_clock, body, updated_at`,
      [body, id, expectedVersion],
    )
    if (updated.rowCount !== 1 || !updated.rows[0]) {
      const latest = await client.query<{ version: number }>("SELECT version FROM signals WHERE id = $1", [id])
      throw new SignalDocumentConflictError(Number(latest.rows[0]?.version ?? expectedVersion))
    }
    await client.query("COMMIT")
    return asDocument(updated.rows[0])
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    if (error instanceof SignalDocumentConflictError) {
      emitMetric("signal_version_conflicts", 1, { operation: "put" })
    }
    throw error
  } finally {
    client.release()
    emitMetric("signal_put_duration_ms", performance.now() - startedAt)
  }
}

export async function appendSignalReply(
  db: Pool,
  signalId: string,
  wallet: string,
  body: string,
  parentVersion: number,
  signature: string,
): Promise<{ id: string; signal_id: string; author_wallet: string; body: string; parent_version: number; created_at: string }> {
  const client: PoolClient = await db.connect()
  try {
    await client.query("BEGIN")
    const parent = await client.query<{ version: number }>(
      "SELECT version FROM signals WHERE id = $1 FOR UPDATE",
      [signalId],
    )
    if (!parent.rows[0]) throw new SignalDocumentNotFoundError()
    const currentVersion = Number(parent.rows[0].version)
    if (currentVersion !== parentVersion) {
      throw new SignalDocumentConflictError(currentVersion)
    }
    const result = await client.query(
      `INSERT INTO signal_replies (id, signal_id, author_wallet, signature_hash, parent_version, body)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, signal_id, author_wallet, body, parent_version, created_at`,
      [randomUUID(), signalId, wallet, createHash("sha256").update(signature).digest("hex"), parentVersion, body],
    )
    await client.query("COMMIT")
    return result.rows[0] as { id: string; signal_id: string; author_wallet: string; body: string; parent_version: number; created_at: string }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined)
    if (error instanceof SignalDocumentConflictError) {
      emitMetric("signal_version_conflicts", 1, { operation: "reply" })
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "23505") {
      throw new SignalReplyReplayError()
    }
    throw error
  } finally {
    client.release()
  }
}

export async function getSignalHistory(
  db: Pool,
  id: string,
  sinceVersion: number,
  limit = 100,
): Promise<SignalHistoryEntry[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 100)
  const result = await db.query<SignalHistoryEntry>(
    `SELECT signal_id, version, body, updated_at
     FROM signal_history
     WHERE signal_id = $1 AND version > $2
     ORDER BY version ASC
     LIMIT $3`,
    [id, sinceVersion, safeLimit],
  )
  return result.rows
}