/**
 * Migrates JSON signal sidecars (signals.json, signal-replies.json,
 * signal-versions.json) into the Postgres schema used when DATABASE_URL is set.
 *
 * Usage:
 *   DATABASE_URL=postgres://... npm run migrate:signals:postgres
 *   DATABASE_URL=postgres://... npm run migrate:signals:postgres -- --dry-run
 *
 * Idempotent: inserts use ON CONFLICT DO NOTHING keyed on primary keys, so a
 * re-run after a partial migration never duplicates rows or overwrites newer
 * Postgres state.
 */
import { readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Pool } from "pg"

const MIGRATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  author_wallet TEXT NOT NULL,
  author_display TEXT NOT NULL,
  channel TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  nft_token_id INTEGER,
  nft_collection_id INTEGER,
  nft_name TEXT,
  nft_image TEXT,
  upvotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  signature TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  vector_clock JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (id, version)
);
CREATE TABLE IF NOT EXISTS signal_replies (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  author_wallet TEXT NOT NULL,
  author_display TEXT NOT NULL,
  body TEXT NOT NULL,
  upvotes JSONB NOT NULL DEFAULT '[]'::jsonb,
  parent_version INTEGER,
  vector_clock JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL,
  signature TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_versions (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  edited_by TEXT NOT NULL,
  edited_at BIGINT NOT NULL,
  UNIQUE (signal_id, version)
);
CREATE TABLE IF NOT EXISTS signal_crdt_docs (
  signal_id TEXT PRIMARY KEY REFERENCES signals(id) ON DELETE CASCADE,
  snapshot_b64 TEXT NOT NULL,
  state_vector_b64 TEXT NOT NULL,
  update_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_crdt_updates (
  id TEXT PRIMARY KEY,
  signal_id TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
  update_b64 TEXT NOT NULL,
  author_wallet TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
`

function serverDataJsonPath(name: "signals" | "signalReplies" | "signalVersions"): string {
  const names = {
    signals: "signals.json",
    signalReplies: "signal-replies.json",
    signalVersions: "signal-versions.json",
  } as const
  const root = process.env.PHASE_SERVER_DATA_DIR?.trim()
    ?? (process.env.VERCEL ? path.join(os.tmpdir(), "phase-server-data") : path.join(process.cwd(), ".data"))
  return path.join(root, names[name])
}

type JsonSignal = {
  id?: string
  author_wallet?: string
  author_display?: string
  channel?: string
  title?: string
  body?: string
  nft_token_id?: number
  nft_collection_id?: number
  nft_name?: string
  nft_image?: string
  upvotes?: string[]
  created_at?: number
  updated_at?: number
  signature?: string
  version?: number
  vector_clock?: Record<string, number>
}

type JsonReply = {
  id?: string
  signal_id?: string
  author_wallet?: string
  author_display?: string
  body?: string
  upvotes?: string[]
  parent_version?: number
  vector_clock?: Record<string, number>
  created_at?: number
  signature?: string
}

type JsonVersion = {
  id?: string
  signal_id?: string
  version?: number
  title?: string
  body?: string
  edited_by?: string
  edited_at?: number
}

async function readStore<T>(filePath: string): Promise<T[]> {
  try {
    const raw = await readFile(filePath, "utf8")
    if (!raw.trim()) return []
    const parsed = JSON.parse(raw) as Record<string, T> | T[]
    return Array.isArray(parsed) ? parsed : Object.values(parsed)
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return []
    }
    throw error
  }
}

async function main() {
  const dryRun = process.argv.includes("--dry-run")
  const connectionString = process.env.DATABASE_URL?.trim()
  if (!connectionString) {
    throw new Error("DATABASE_URL is required")
  }

  const [signals, replies, versions] = await Promise.all([
    readStore<JsonSignal>(serverDataJsonPath("signals")),
    readStore<JsonReply>(serverDataJsonPath("signalReplies")),
    readStore<JsonVersion>(serverDataJsonPath("signalVersions")),
  ])

  console.log(
    `migrate-signals-to-postgres: found ${signals.length} signals, ${replies.length} replies, ${versions.length} history rows (dryRun=${dryRun})`,
  )
  if (dryRun) return

  const pool = new Pool({ connectionString })
  const client = await pool.connect()
  let insertedSignals = 0
  let insertedReplies = 0
  let insertedVersions = 0

  try {
    await client.query(MIGRATION_SCHEMA)
    await client.query("BEGIN")

    for (const signal of signals) {
      if (!signal.id || !signal.author_wallet) continue
      const createdAt = signal.created_at ?? Date.now()
      const result = await client.query(
        `INSERT INTO signals (
           id, author_wallet, author_display, channel, title, body,
           nft_token_id, nft_collection_id, nft_name, nft_image,
           upvotes, created_at, updated_at, signature, version, vector_clock
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11::jsonb, $12, $13, $14, $15, $16::jsonb
         ) ON CONFLICT (id) DO NOTHING`,
        [
          signal.id,
          signal.author_wallet,
          signal.author_display ?? `${signal.author_wallet.slice(0, 4)}…${signal.author_wallet.slice(-4)}`,
          signal.channel ?? "general",
          signal.title ?? "",
          signal.body ?? "",
          signal.nft_token_id ?? null,
          signal.nft_collection_id ?? null,
          signal.nft_name ?? null,
          signal.nft_image ?? null,
          JSON.stringify(signal.upvotes ?? []),
          createdAt,
          signal.updated_at ?? createdAt,
          signal.signature ?? "",
          signal.version ?? 1,
          JSON.stringify(signal.vector_clock ?? { migrated: 1 }),
        ],
      )
      insertedSignals += result.rowCount ?? 0
    }

    for (const reply of replies) {
      if (!reply.id || !reply.signal_id) continue
      const result = await client.query(
        `INSERT INTO signal_replies (
           id, signal_id, author_wallet, author_display, body,
           upvotes, parent_version, vector_clock, created_at, signature
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10)
         ON CONFLICT (id) DO NOTHING`,
        [
          reply.id,
          reply.signal_id,
          reply.author_wallet ?? "",
          reply.author_display ?? "",
          reply.body ?? "",
          JSON.stringify(reply.upvotes ?? []),
          reply.parent_version ?? null,
          JSON.stringify(reply.vector_clock ?? { migrated: 1 }),
          reply.created_at ?? Date.now(),
          reply.signature ?? "",
        ],
      )
      insertedReplies += result.rowCount ?? 0
    }

    for (const version of versions) {
      if (!version.id || !version.signal_id || version.version === undefined) continue
      const result = await client.query(
        `INSERT INTO signal_versions (id, signal_id, version, title, body, edited_by, edited_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (signal_id, version) DO NOTHING`,
        [
          version.id,
          version.signal_id,
          version.version,
          version.title ?? "",
          version.body ?? "",
          version.edited_by ?? "",
          version.edited_at ?? Date.now(),
        ],
      )
      insertedVersions += result.rowCount ?? 0
    }

    await client.query("COMMIT")
    console.log(
      `migrate-signals-to-postgres: inserted ${insertedSignals} signals, ${insertedReplies} replies, ${insertedVersions} history rows`,
    )
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
