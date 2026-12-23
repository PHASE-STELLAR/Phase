/**
 * Postgres integration coverage for the version+CAS signal store and the CRDT
 * draft tables. Runs only when TEST_DATABASE_URL points at a disposable
 * database, e.g.:
 *
 *   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/phase_test \
 *     npx tsx --test lib/__tests__/signal-postgres.test.ts
 */
import { describe, it, before, after, beforeEach } from "node:test"
import * as assert from "node:assert/strict"
import {
  SignalEditError,
  VersionConflictError,
  createReply,
  createSignal,
  editSignal,
  getReplies,
  getSignal,
  getSignals,
  upvoteSignal,
  type Signal,
} from "@/lib/signal-store"
import {
  ensureSignalPostgresSchema,
  getSignalPgPool,
  resetSignalPgPoolForTests,
  resetSignalPostgresForTests,
} from "@/lib/signal-store-postgres"
import {
  applySignalLoreUpdate,
  captureSignalLoreEdit,
  createSignalLoreDoc,
  encodeSignalLoreStateVector,
  readSignalLore,
} from "@/lib/signal-crdt"
import {
  mergeSignalLoreUpdate,
  readSignalLoreDraft,
  syncSignalLoreDraftToCommitted,
} from "@/lib/signal-crdt-store"
import {
  getSignalVersionMetric,
  resetSignalVersionMetrics,
} from "@/lib/signal-version-metrics"

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim()
const pgIt = TEST_DATABASE_URL ? it : it.skip
const CONCURRENCY = 50

let previousDatabaseUrl: string | undefined
let previousBackend: string | undefined
let previousFlag: string | undefined
let previousDataDir: string | undefined

function walletFor(i: number): string {
  return `G${String(i).padStart(55, "C")}`
}

function seedSignal(title = "PG signal"): Promise<Signal> {
  return createSignal({
    author_wallet: walletFor(1),
    author_display: "Author",
    channel: "general",
    title,
    body: "pg body",
    upvotes: [],
    signature: "sig",
  })
}

describe("Postgres signal store (version + CAS)", () => {
  before(async () => {
    if (!TEST_DATABASE_URL) return
    previousDatabaseUrl = process.env.DATABASE_URL
    previousBackend = process.env.SIGNAL_STORE_BACKEND
    previousFlag = process.env.FEATURE_PHASE_141
    previousDataDir = process.env.PHASE_SERVER_DATA_DIR
    process.env.DATABASE_URL = TEST_DATABASE_URL
    process.env.SIGNAL_STORE_BACKEND = "postgres"
    process.env.FEATURE_PHASE_141 = "1"
    delete process.env.PHASE_SERVER_DATA_DIR
    await resetSignalPgPoolForTests()
    await ensureSignalPostgresSchema()
  })

  after(async () => {
    if (!TEST_DATABASE_URL) return
    await resetSignalPgPoolForTests()
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousBackend === undefined) delete process.env.SIGNAL_STORE_BACKEND
    else process.env.SIGNAL_STORE_BACKEND = previousBackend
    if (previousFlag === undefined) delete process.env.FEATURE_PHASE_141
    else process.env.FEATURE_PHASE_141 = previousFlag
    if (previousDataDir === undefined) delete process.env.PHASE_SERVER_DATA_DIR
    else process.env.PHASE_SERVER_DATA_DIR = previousDataDir
  })

  beforeEach(async () => {
    if (!TEST_DATABASE_URL) return
    resetSignalVersionMetrics()
    await resetSignalPostgresForTests()
  })

  pgIt("creates the signals schema with id PK, version INT, vector_clock JSONB", async () => {
    const pool = getSignalPgPool()
    const columns = await pool.query<{
      column_name: string
      data_type: string
      udt_name: string
    }>(
      `SELECT column_name, data_type, udt_name
         FROM information_schema.columns
        WHERE table_name = 'signals'
        ORDER BY ordinal_position`,
    )
    const byName = new Map(columns.rows.map((r) => [r.column_name, r]))
    assert.equal(byName.get("id")?.data_type, "text")
    assert.equal(byName.get("version")?.data_type, "integer")
    assert.equal(byName.get("vector_clock")?.udt_name, "jsonb")

    const pk = await pool.query<{ column_name: string }>(
      `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
        WHERE tc.table_name = 'signals' AND tc.constraint_type = 'PRIMARY KEY'`,
    )
    assert.deepEqual(
      pk.rows.map((r) => r.column_name),
      ["id"],
    )
  })

  pgIt("serializes 50 concurrent creates without losing any row", async () => {
    const created = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        createSignal({
          author_wallet: walletFor(100 + i),
          author_display: `PG author ${i}`,
          channel: "general",
          title: `Signal ${i}`,
          body: "body",
          upvotes: [],
          signature: "sig",
        }),
      ),
    )
    const all = await getSignals(undefined, "new")
    assert.equal(created.length, CONCURRENCY)
    assert.equal(all.length, CONCURRENCY)
    assert.equal(new Set(created.map((s) => s.id)).size, CONCURRENCY)
  })

  pgIt("keeps all 50 concurrent upvotes via CAS retries", async () => {
    const signal = await seedSignal()
    await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        upvoteSignal(signal.id, walletFor(200 + i)),
      ),
    )
    const stored = await getSignal(signal.id)
    assert.ok(stored)
    assert.equal(stored!.upvotes.length, CONCURRENCY)
    assert.equal(stored!.version, CONCURRENCY + 1)
  })

  pgIt("allows exactly one of 50 concurrent edits at the same expected version", async () => {
    const signal = await seedSignal()
    const results = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        editSignal(signal.id, signal.author_wallet, { body: `Body w${i}` }, 1),
      ),
    )
    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r) => r.status === "rejected")
    assert.equal(fulfilled.length, 1)
    assert.equal(rejected.length, CONCURRENCY - 1)
    for (const r of rejected) {
      assert.ok(r.status === "rejected" && r.reason instanceof SignalEditError)
      assert.equal((r as PromiseRejectedResult).reason.code, "CONFLICT")
    }
    assert.equal(getSignalVersionMetric("signal_version_conflicts"), CONCURRENCY - 1)

    const stored = await getSignal(signal.id)
    assert.ok(stored)
    assert.equal(stored!.version, 2)
    let matches = 0
    for (let i = 0; i < CONCURRENCY; i++) {
      if (stored!.body === `Body w${i}`) matches++
    }
    assert.equal(matches, 1)
  })

  pgIt("accepts 50 replies at the parent version and rejects stale parent versions", async () => {
    const signal = await seedSignal()
    const replies = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        createReply(
          {
            signal_id: signal.id,
            author_wallet: walletFor(300 + i),
            author_display: `Replier ${i}`,
            body: `reply ${i}`,
            upvotes: [],
            signature: "sig",
          },
          1,
        ),
      ),
    )
    assert.equal(replies.length, CONCURRENCY)
    assert.equal((await getReplies(signal.id)).length, CONCURRENCY)

    await editSignal(signal.id, signal.author_wallet, { body: "moved" }, 1)
    await assert.rejects(
      () =>
        createReply(
          {
            signal_id: signal.id,
            author_wallet: walletFor(500),
            author_display: "Late",
            body: "stale",
            upvotes: [],
            signature: "sig",
          },
          1,
        ),
      (error: unknown) =>
        error instanceof VersionConflictError && error.currentVersion === 2,
    )
    assert.equal((await getReplies(signal.id)).length, CONCURRENCY)
  })

  pgIt("converges 50 concurrent Yjs draft merges through the advisory-lock transaction", async () => {
    const signal = await seedSignal()
    const draft = await readSignalLoreDraft(signal.id)
    const updates = Array.from({ length: CONCURRENCY }, (_, i) => {
      const doc = createSignalLoreDoc()
      applySignalLoreUpdate(doc, draft.update)
      const update = captureSignalLoreEdit(
        doc,
        "body",
        `${readSignalLore(doc).body} ·pg${i}`,
      )
      assert.ok(update)
      return update!
    })

    const results = await Promise.all(
      updates.map((update, i) =>
        mergeSignalLoreUpdate(signal.id, update, walletFor(i)),
      ),
    )
    assert.equal(results.every((r) => r.concurrent), true)

    const merged = await readSignalLoreDraft(signal.id)
    assert.equal(merged.updateCount, CONCURRENCY)
    for (let i = 0; i < CONCURRENCY; i++) {
      assert.ok(merged.snapshot.body.includes(`·pg${i}`), `missing pg writer ${i}`)
    }

    // In-place commit sync keeps existing replicas on the same Y.Doc identity.
    const replica = createSignalLoreDoc()
    applySignalLoreUpdate(replica, draft.update)
    const before = await readSignalLoreDraft(signal.id, encodeSignalLoreStateVector(replica))
    await syncSignalLoreDraftToCommitted(signal.id, {
      title: "Committed title",
      body: "Committed body",
    })
    const after = await readSignalLoreDraft(signal.id, encodeSignalLoreStateVector(replica))
    applySignalLoreUpdate(replica, before.update)
    applySignalLoreUpdate(replica, after.update)
    assert.deepEqual(readSignalLore(replica), {
      title: "Committed title",
      body: "Committed body",
    })
  })
})
