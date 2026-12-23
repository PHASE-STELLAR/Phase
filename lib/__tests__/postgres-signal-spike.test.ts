import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { Pool } from "pg"
import {
  appendSignalReply,
  getSignalDocument,
  putSignalBody,
  SignalDocumentConflictError,
} from "@/lib/postgres-signal-spike"

const databaseUrl = process.env.SIGNAL_SPIKE_TEST_DATABASE_URL
const schema = `signal_spike_test_${randomUUID().replaceAll("-", "")}`
const describeWithDatabase = describe.skipIf(!databaseUrl)
let adminPool: Pool | undefined
let testPool: Pool | undefined

describeWithDatabase("PostgreSQL signal CAS integration", () => {
  beforeAll(async () => {
    adminPool = new Pool({ connectionString: databaseUrl })
    await adminPool.query(`CREATE SCHEMA "${schema}"`)
    testPool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema}`,
      max: 20,
    })
    await testPool.query(`
      CREATE TABLE signals (
        id TEXT PRIMARY KEY,
        author_wallet TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        vector_clock JSONB NOT NULL DEFAULT '{}'::jsonb,
        body TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE signal_history (
        signal_id TEXT NOT NULL REFERENCES signals(id),
        version INTEGER NOT NULL,
        body TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (signal_id, version)
      );
      CREATE TABLE signal_replies (
        id TEXT PRIMARY KEY,
        signal_id TEXT NOT NULL REFERENCES signals(id),
        author_wallet TEXT NOT NULL,
        signature_hash TEXT NOT NULL UNIQUE,
        parent_version INTEGER NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `)
  })

  beforeEach(async () => {
    await testPool!.query("TRUNCATE signal_history, signal_replies, signals CASCADE")
    await testPool!.query(
      "INSERT INTO signals (id, author_wallet, body) VALUES ($1, $2, $3)",
      ["concurrent", "G_OWNER", "initial"],
    )
  })

  afterAll(async () => {
    await testPool?.end()
    if (adminPool) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      await adminPool.end()
    }
  })

  it("serializes 50 writers on one expected version with no overwritten winner", async () => {
    const outcomes = await Promise.allSettled(
      Array.from({ length: 50 }, (_, index) =>
        putSignalBody(testPool!, "concurrent", `body-${index}`, 1, "G_OWNER"),
      ),
    )
    const accepted = outcomes.filter((outcome) => outcome.status === "fulfilled")
    const conflicts = outcomes.filter((outcome) => outcome.status === "rejected")

    expect(accepted).toHaveLength(1)
    expect(conflicts).toHaveLength(49)
    expect(conflicts.every((outcome) =>
      outcome.status === "rejected" && outcome.reason instanceof SignalDocumentConflictError,
    )).toBe(true)
    expect(await getSignalDocument(testPool!, "concurrent")).toMatchObject({ version: 2 })
    const history = await testPool!.query("SELECT version FROM signal_history WHERE signal_id = $1", ["concurrent"])
    expect(history.rows).toHaveLength(1)
  })

  it("checks the parent version and appends the reply in one transaction", async () => {
    await putSignalBody(testPool!, "concurrent", "updated", 1, "G_OWNER")

    await expect(appendSignalReply(testPool!, "concurrent", "G_REPLIER", "reply", 1, "signed-proof"))
      .rejects.toBeInstanceOf(SignalDocumentConflictError)
    const replies = await testPool!.query("SELECT id FROM signal_replies WHERE signal_id = $1", ["concurrent"])
    expect(replies.rows).toHaveLength(0)
  })
})