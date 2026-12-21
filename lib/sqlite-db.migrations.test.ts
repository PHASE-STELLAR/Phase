import { afterEach, describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { runSqliteMigrations } from "@/lib/sqlite-db"

describe("runSqliteMigrations", () => {
  let db: DatabaseSync | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  it("upgrades an unversioned database and records its checksum", () => {
    db = new DatabaseSync(":memory:")
    db.exec("CREATE TABLE legacy_fixture (id TEXT PRIMARY KEY, value TEXT NOT NULL);")
    db.prepare("INSERT INTO legacy_fixture (id, value) VALUES (?, ?)").run("keep-me", "legacy-data")

    runSqliteMigrations(db)

    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1)
    expect(db.prepare("SELECT name, checksum FROM schema_migrations WHERE version = 1").get()).toMatchObject({
      name: "initial-schema-and-legacy-upgrades",
    })
    expect(db.prepare("SELECT value FROM legacy_fixture WHERE id = ?").get("keep-me")).toEqual({
      value: "legacy-data",
    })
  })

  it("does not rerun or rewrite an already-applied migration", () => {
    db = new DatabaseSync(":memory:")
    runSqliteMigrations(db)
    const first = db.prepare("SELECT applied_at, checksum FROM schema_migrations WHERE version = 1").get()
    runSqliteMigrations(db)
    const second = db.prepare("SELECT applied_at, checksum FROM schema_migrations WHERE version = 1").get()
    expect(second).toEqual(first)
  })

  it("upgrades a legacy v0 signals table without losing existing rows", () => {
    db = new DatabaseSync(":memory:")
    runSqliteMigrations(db)
    db.prepare(`
      INSERT INTO signals (id, author_wallet, author_display, channel, title, body, created_at, signature)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run("legacy-signal", "GLEGACY", "Legacy author", "general", "Legacy title", "Legacy body", 123, "legacy-signature")

    // Recreate the pre-migration shape: no user_version, no ledger, and no
    // signature/version columns added by the initial migration.
    db.exec("ALTER TABLE signals DROP COLUMN signature_verified;")
    db.exec("ALTER TABLE signals DROP COLUMN version;")
    db.exec("DROP TABLE schema_migrations;")
    db.exec("PRAGMA user_version = 0;")

    runSqliteMigrations(db)

    expect(db.prepare("SELECT id, title, body, version, signature_verified FROM signals WHERE id = ?").get("legacy-signal")).toMatchObject({
      id: "legacy-signal",
      title: "Legacy title",
      body: "Legacy body",
      version: 1,
      signature_verified: 0,
    })
  })

  it("rejects a changed migration checksum on a versioned database", () => {
    db = new DatabaseSync(":memory:")
    runSqliteMigrations(db)
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run("tampered")
    expect(() => runSqliteMigrations(db!)).toThrow(/checksum does not match/)
  })

  it("rejects a database schema newer than the application", () => {
    db = new DatabaseSync(":memory:")
    db.exec("PRAGMA user_version = 99")
    expect(() => runSqliteMigrations(db!)).toThrow(/newer than this application supports/)
  })
})
