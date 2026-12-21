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

  it("rejects a database schema newer than the application", () => {
    db = new DatabaseSync(":memory:")
    db.exec("PRAGMA user_version = 99")
    expect(() => runSqliteMigrations(db!)).toThrow(/newer than this application supports/)
  })
})
