import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { serverDataJsonPath } from "@/lib/server-data-paths";
import { INITIAL_SCHEMA as SCHEMA } from "@/lib/db/migrations/001_initial";

// ---------------------------------------------------------------------------
// Issue #36: Marketplace & Signal stores, migrated from full-file JSON reads
// on every request to an indexed, normalized SQLite schema.
//
// Uses Node's built-in `node:sqlite` (stable-ish since Node 22.5, no native
// build step / node-gyp dependency required) rather than a third-party
// driver, since this runs in Next.js server routes on both local dev and
// Vercel's Node runtime.
// ---------------------------------------------------------------------------

let db: DatabaseSync | null = null;



// Issue #89 (phase-140): `listings` predates the creator/royalty concept, so
// the columns are added additively to the existing table rather than baked
// into CREATE TABLE — that would no-op on a database file created before this
// change. Both are nullable; a listing without them is simply not eligible
// for royalty enforcement (phase-140 off, or no creator on file).
const LISTING_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: "contract_id", ddl: "contract_id TEXT" },
  { name: "creator_wallet", ddl: "creator_wallet TEXT" },
  { name: "royalty_bps", ddl: "royalty_bps INTEGER" },
  // Spike 673 (phase-editions): per-collection edition numbering. Nullable; NULL = uneditioned legacy row.
  { name: "edition_number", ddl: "edition_number INTEGER" },
  { name: "edition_size", ddl: "edition_size INTEGER" },
  { name: "is_artist_proof", ddl: "is_artist_proof INTEGER NOT NULL DEFAULT 0" },
  { name: "supply_mode", ddl: "supply_mode TEXT" },
  // Spike 672 (phase-timed-drops): server-authoritative drop window. NULL = no window (always live).
  { name: "drop_start_at", ddl: "drop_start_at INTEGER" },
  { name: "drop_end_at", ddl: "drop_end_at INTEGER" },
  // Spike 675 (phase-dutch-auction): descending-price primary mint. NULLs = fixed-price legacy row.
  { name: "dutch_start_price", ddl: "dutch_start_price REAL" },
  { name: "dutch_floor_price", ddl: "dutch_floor_price REAL" },
  { name: "dutch_end_at", ddl: "dutch_end_at INTEGER" },
  // Spike 674 (phase-collab-splits): N-way payee list as JSON (validated at write). NULL = single-creator.
  { name: "split_payees_json", ddl: "split_payees_json TEXT" },
];

function ensureListingColumns(conn: DatabaseSync): void {
  const existing = new Set(
    (conn.prepare("PRAGMA table_info(listings)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  for (const column of LISTING_COLUMNS) {
    if (!existing.has(column.name)) {
      conn.exec(`ALTER TABLE listings ADD COLUMN ${column.ddl};`);
    }
  }
}

// Issue #230: same additive pattern for `offers` — `wash_flagged` was added
// after the table shipped, so an existing database file needs the ALTER.
const OFFER_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: "wash_flagged", ddl: "wash_flagged INTEGER NOT NULL DEFAULT 0" },
  { name: "wash_reason", ddl: "wash_reason TEXT" },
  // phase-143: when the seller accepted/rejected. Comps decay from the sale,
  // not from when the bid was first placed (up to 48h earlier).
  { name: "decided_at", ddl: "decided_at INTEGER" },
];

function ensureOfferColumns(conn: DatabaseSync): void {
  const existing = new Set(
    (conn.prepare("PRAGMA table_info(offers)").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  for (const column of OFFER_COLUMNS) {
    if (!existing.has(column.name)) {
      conn.exec(`ALTER TABLE offers ADD COLUMN ${column.ddl};`);
    }
  }
}

/**
 * Returns the process-wide SQLite connection, creating and migrating the
 * schema on first use. Safe to call from any request handler; `node:sqlite`
 * serializes access on a single connection per process.
 */
const SQLITE_SCHEMA_VERSION = 1

function addColumnIfMissing(conn: DatabaseSync, table: string, column: string, ddl: string): void {
  const existing = new Set(
    (conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
  )
  if (!existing.has(column)) conn.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`)
}

function migrationChecksum(): string {
  return createHash("sha256")
    .update(SCHEMA)
    .update(JSON.stringify({ listing: LISTING_COLUMNS, offer: OFFER_COLUMNS }))
    .update("signals.signature_verified;signal_replies.signature_verified;signals.version;signals.version<=0=>1")
    .digest("hex")
}

/**
 * Applies the legacy schema exactly once. Existing installations are treated as
 * version 0 and upgraded transactionally; subsequent getDb() calls only read
 * PRAGMA user_version and the migration ledger.
 */
export function runSqliteMigrations(conn: DatabaseSync): void {
  const currentVersion = Number(
    (conn.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
  )
  if (currentVersion > SQLITE_SCHEMA_VERSION) {
    throw new Error(`SQLite schema version ${currentVersion} is newer than this application supports (${SQLITE_SCHEMA_VERSION}).`)
  }

  if (currentVersion === SQLITE_SCHEMA_VERSION) {
    const applied = conn.prepare(
      "SELECT checksum FROM schema_migrations WHERE version = ?",
    ).get(SQLITE_SCHEMA_VERSION) as { checksum: string } | undefined
    if (!applied || applied.checksum !== migrationChecksum()) {
      throw new Error("SQLite migration ledger is missing or its checksum does not match the applied schema.")
    }
    return
  }

  conn.exec("BEGIN IMMEDIATE;")
  try {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );
    `)
    conn.exec(SCHEMA)
    ensureListingColumns(conn)
    ensureOfferColumns(conn)
    addColumnIfMissing(conn, "signals", "signature_verified", "signature_verified INTEGER NOT NULL DEFAULT 0")
    addColumnIfMissing(conn, "signal_replies", "signature_verified", "signature_verified INTEGER NOT NULL DEFAULT 0")
    addColumnIfMissing(conn, "signals", "version", "version INTEGER NOT NULL DEFAULT 1")
    // One-time data repair belongs to this migration, never to warm startup.
    conn.exec("UPDATE signals SET version = 1 WHERE version <= 0;")
    conn.prepare(
      "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
    ).run(SQLITE_SCHEMA_VERSION, "initial-schema-and-legacy-upgrades", migrationChecksum(), Date.now())
    conn.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};`)
    conn.exec("COMMIT;")
  } catch (error) {
    conn.exec("ROLLBACK;")
    throw error
  }
}

/**
 * Returns the process-wide SQLite connection, creating and migrating the
 * schema on first use. Warm calls do no schema DDL or data backfills.
 */
export function getDb(): DatabaseSync {
  if (db) return db

  const dbPath = serverDataJsonPath("sqliteDb")
  mkdirSync(path.dirname(dbPath), { recursive: true })

  const connection = new DatabaseSync(dbPath)
  try {
    connection.exec("PRAGMA busy_timeout = 5000;")
    connection.exec("PRAGMA journal_mode = WAL;")
    connection.exec("PRAGMA foreign_keys = ON;")
    runSqliteMigrations(connection)
    db = connection
    return connection
  } catch (error) {
    connection.close()
    throw error
  }
}
/** Test-only: drop the cached connection so a fresh one is opened next call. */
export function resetDbForTests(): void {
  db?.close();
  db = null;
}
