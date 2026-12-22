import { describe, it, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  SignalEditError,
  SignalStoreCorruptionError,
  VersionConflictError,
  createReply,
  createSignal,
  editSignal,
  getReplies,
  getSignal,
  getSignalVersionHistory,
  getSignals,
  parseVersionHeader,
  signalETag,
  upvoteSignal,
  type Signal,
} from "@/lib/signal-store"
import { serverDataJsonPath } from "@/lib/server-data-paths"
import { getSignalVersionMetric, resetSignalVersionMetrics } from "@/lib/signal-version-metrics"

const CONCURRENCY = 50

let dataDir: string
let previousDataDir: string | undefined
let previousBackend: string | undefined

beforeEach(async () => {
  resetSignalVersionMetrics()
  dataDir = await mkdtemp(path.join(os.tmpdir(), "phase-signal-cas-"))
  previousDataDir = process.env.PHASE_SERVER_DATA_DIR
  process.env.PHASE_SERVER_DATA_DIR = dataDir
  previousBackend = process.env.SIGNAL_STORE_BACKEND
  process.env.SIGNAL_STORE_BACKEND = "json"
})

afterEach(async () => {
  if (previousBackend === undefined) delete process.env.SIGNAL_STORE_BACKEND
  else process.env.SIGNAL_STORE_BACKEND = previousBackend
  if (previousDataDir === undefined) delete process.env.PHASE_SERVER_DATA_DIR
  else process.env.PHASE_SERVER_DATA_DIR = previousDataDir
  await rm(dataDir, { recursive: true, force: true })
})

function walletFor(i: number): string {
  return `G${String(i).padStart(55, "A")}`
}

async function seedSignal(title = "Signal"): Promise<Signal> {
  return createSignal({
    author_wallet: walletFor(1),
    author_display: "Author",
    channel: "general",
    title,
    body: "Body",
    upvotes: [],
    signature: "sig",
  })
}

describe("signal version + CAS contract", () => {
  it("formats and parses ETag / If-Match versions", () => {
    assert.equal(signalETag(7), '"7"')
    assert.equal(parseVersionHeader('"7"'), 7)
    assert.equal(parseVersionHeader("7"), 7)
    assert.equal(parseVersionHeader(" 12 "), 12)
    for (const bad of ["*", "0", "-1", "1.5", "abc", "", '""']) {
      assert.equal(parseVersionHeader(bad), null, `expected ${JSON.stringify(bad)} to be invalid`)
    }
  })

  it("backfills version 1 and an empty vector clock on legacy records", async () => {
    const legacy = {
      id: "legacy01",
      author_wallet: walletFor(1),
      author_display: "Legacy",
      channel: "general",
      title: "Legacy title",
      body: "Legacy body",
      upvotes: [],
      created_at: 1700000000000,
      signature: "sig",
    }
    await writeFile(serverDataJsonPath("signals"), JSON.stringify({ [legacy.id]: legacy }), "utf8")
    const signal = await getSignal(legacy.id)
    assert.ok(signal)
    assert.equal(signal!.version, 1)
    assert.deepEqual(signal!.vector_clock, {})
    assert.equal(signal!.updated_at, legacy.created_at)

    const edited = await editSignal(legacy.id, legacy.author_wallet, { body: "Updated" }, 1)
    assert.equal(edited.signal.version, 2)
    assert.equal(edited.signal.body, "Updated")
  })

  it("losslessly serializes 50 concurrent creates", async () => {
    const created = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        createSignal({
          author_wallet: walletFor(100 + i),
          author_display: `Author ${i}`,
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

  it("keeps every upvote when 50 wallets toggle concurrently", async () => {
    const signal = await seedSignal()
    await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) => upvoteSignal(signal.id, walletFor(200 + i))),
    )
    const stored = await getSignal(signal.id)
    assert.ok(stored)
    assert.equal(stored!.upvotes.length, CONCURRENCY)
    assert.equal(stored!.version, CONCURRENCY + 1)
    assert.ok(Object.keys(stored!.vector_clock).length >= 1)
  })

  it("rejects a stale expectedVersion with VersionConflictError and counts it", async () => {
    const signal = await seedSignal()
    await upvoteSignal(signal.id, walletFor(10))
    await assert.rejects(
      () => upvoteSignal(signal.id, walletFor(11), 1),
      (error: unknown) => error instanceof VersionConflictError && error.currentVersion === 2,
    )
    assert.equal(getSignalVersionMetric("signal_version_conflicts"), 1)
  })

  it("allows exactly one of 50 concurrent edits at the same base version", async () => {
    const signal = await seedSignal("Shared")
    const base = await getSignal(signal.id)
    assert.ok(base)
    const results = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        editSignal(
          signal.id,
          signal.author_wallet,
          { body: `Body (w${i})` },
          base!.version,
        ),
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
    assert.equal(stored!.version, base!.version + 1)
    let tokens = 0
    for (let i = 0; i < CONCURRENCY; i++) {
      if (stored!.body.includes(`(w${i})`)) tokens++
    }
    assert.equal(tokens, 1)
  })

  it("snapshots pre-edit lore into append-only history", async () => {
    const signal = await seedSignal("Title v1")
    const first = await editSignal(signal.id, signal.author_wallet, { title: "Title v2" }, 1)
    assert.equal(first.signal.version, 2)
    const second = await editSignal(
      signal.id,
      signal.author_wallet,
      { title: "Title v3", body: "Body v3" },
      2,
    )
    assert.equal(second.signal.version, 3)

    const history = await getSignalVersionHistory(signal.id)
    assert.equal(history.length, 2)
    assert.equal(history[0]!.title, "Title v1")
    assert.equal(history[1]!.title, "Title v2")
    assert.equal(history[0]!.version, 2)
    assert.equal(history[1]!.version, 3)
  })

  it("forbids non-author edits and refuses empty patches", async () => {
    const signal = await seedSignal()
    await assert.rejects(
      () => editSignal(signal.id, walletFor(999), { title: "Nope" }, 1),
      (error: unknown) => error instanceof SignalEditError && error.code === "FORBIDDEN",
    )
    await assert.rejects(
      () => editSignal(signal.id, signal.author_wallet, {}, 1),
      (error: unknown) => error instanceof SignalEditError && error.code === "VALIDATION_FAILED",
    )
    await assert.rejects(
      () => editSignal(signal.id, signal.author_wallet, { body: "   " }, 1),
      (error: unknown) => error instanceof SignalEditError && error.code === "VALIDATION_FAILED",
    )
  })

  it("requires the parent version for replies at the store level when supplied and rejects stale ones", async () => {
    const signal = await seedSignal()
    const baseVersion = signal.version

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
          baseVersion,
        ),
      ),
    )
    assert.equal(replies.length, CONCURRENCY)
    assert.equal((await getReplies(signal.id)).length, CONCURRENCY)
    assert.equal(replies.every((r) => r.parent_version === baseVersion), true)

    // Move the parent, then every reply composed against the old version is
    // rejected rather than silently accepted.
    await editSignal(signal.id, signal.author_wallet, { body: "Moved" }, baseVersion)
    await assert.rejects(
      () =>
        createReply(
          {
            signal_id: signal.id,
            author_wallet: walletFor(500),
            author_display: "Late",
            body: "stale reply",
            upvotes: [],
            signature: "sig",
          },
          baseVersion,
        ),
      (error: unknown) => error instanceof VersionConflictError && error.currentVersion === baseVersion + 1,
    )
    assert.equal((await getReplies(signal.id)).length, CONCURRENCY)
    assert.ok(getSignalVersionMetric("signal_version_conflicts") >= 1)
  })

  it("refuses to read or overwrite a corrupt store", async () => {
    const filePath = serverDataJsonPath("signals")
    await writeFile(filePath, "{not valid json", "utf8")
    await assert.rejects(() => getSignals(), (error: unknown) => error instanceof SignalStoreCorruptionError)
    await assert.rejects(
      () =>
        createSignal({
          author_wallet: walletFor(1),
          author_display: "A",
          channel: "general",
          title: "T",
          body: "B",
          upvotes: [],
          signature: "sig",
        }),
      (error: unknown) => error instanceof SignalStoreCorruptionError,
    )
    assert.equal(await readFile(filePath, "utf8"), "{not valid json")
  })
})
