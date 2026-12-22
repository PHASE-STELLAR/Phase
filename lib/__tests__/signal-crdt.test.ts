import { describe, it, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createSignal, getSignal, type Signal } from "@/lib/signal-store"
import {
  applySignalLoreUpdate,
  captureSignalLoreEdit,
  createSignalLoreDoc,
  decodeSignalLoreUpdate,
  encodeSignalLoreDoc,
  encodeSignalLoreStateVector,
  mergeSignalLoreUpdates,
  readSignalLore,
  seedSignalLore,
  signalLoreConverges,
  signalLoreIsUpToDate,
  type SignalLoreField,
  type SignalLoreSnapshot,
} from "@/lib/signal-crdt"
import {
  COMPACT_AFTER_UPDATES,
  SignalCrdtError,
  getSignalLoreDraftStats,
  isSignalCrdtEnabled,
  mergeSignalLoreUpdate,
  readSignalLoreDraft,
  resetSignalLoreDraft,
} from "@/lib/signal-crdt-store"
import {
  getSignalVersionMetric,
  recordSignalCrdtCommit,
  recordSignalVersionConflict,
  resetSignalVersionMetrics,
  snapshotSignalVersionMetrics,
} from "@/lib/signal-version-metrics"

/** Issue #207 asks for 50 concurrent writers on one signal. */
const CONCURRENT_WRITERS = 50

let dataDir: string
let previousDataDir: string | undefined
let previousFlag: string | undefined
let previousBackend: string | undefined

beforeEach(async () => {
  resetSignalVersionMetrics()
  dataDir = await mkdtemp(path.join(os.tmpdir(), "phase-signal-crdt-"))
  previousDataDir = process.env.PHASE_SERVER_DATA_DIR
  process.env.PHASE_SERVER_DATA_DIR = dataDir
  previousFlag = process.env.FEATURE_PHASE_141
  process.env.FEATURE_PHASE_141 = "1"
  previousBackend = process.env.SIGNAL_STORE_BACKEND
  process.env.SIGNAL_STORE_BACKEND = "json"
})

afterEach(async () => {
  if (previousFlag === undefined) delete process.env.FEATURE_PHASE_141
  else process.env.FEATURE_PHASE_141 = previousFlag
  if (previousBackend === undefined) delete process.env.SIGNAL_STORE_BACKEND
  else process.env.SIGNAL_STORE_BACKEND = previousBackend
  if (previousDataDir === undefined) delete process.env.PHASE_SERVER_DATA_DIR
  else process.env.PHASE_SERVER_DATA_DIR = previousDataDir
  await rm(dataDir, { recursive: true, force: true })
})

function seedSignal(title = "Signal title", body = "Signal body"): Promise<Signal> {
  return createSignal({
    author_wallet: syntheticWallet(999),
    author_display: "author",
    channel: "general",
    title,
    body,
    upvotes: [],
    signature: "sig",
  })
}

/** The store does not validate wallet shape (the route does), so keep this cheap. */
function syntheticWallet(i: number): string {
  return `G${String(i).padStart(55, "A")}`
}

/**
 * A replica that co-authors the draft offline: it boots from the given base
 * state, applies its own edits without seeing anyone else's, and returns the
 * Yjs update it would publish.
 */
function replica(
  base: string,
  edits: (current: SignalLoreSnapshot) => Array<[SignalLoreField, string]>,
): string {
  const doc = createSignalLoreDoc()
  applySignalLoreUpdate(doc, base)
  const collected: string[] = []
  for (const [field, next] of edits(readSignalLore(doc))) {
    const update = captureSignalLoreEdit(doc, field, next)
    if (update) collected.push(update)
  }
  return mergeSignalLoreUpdates(collected)
}

describe("phase-141 CRDT document model", () => {
  it("seeds from committed lore and renders it back", () => {
    const doc = createSignalLoreDoc()
    seedSignalLore(doc, { title: "Hello", body: "World" })
    assert.deepEqual(readSignalLore(doc), { title: "Hello", body: "World" })
  })

  it("refuses to seed over content a peer already wrote", () => {
    const doc = createSignalLoreDoc()
    seedSignalLore(doc, { title: "Hello", body: "World" })
    seedSignalLore(doc, { title: "Ignored", body: "Ignored too" })
    assert.deepEqual(readSignalLore(doc), { title: "Hello", body: "World" })
  })

  it("emits no update when the text is unchanged", () => {
    const doc = createSignalLoreDoc()
    seedSignalLore(doc, { title: "Same", body: "Same" })
    assert.equal(captureSignalLoreEdit(doc, "title", "Same"), null)
  })

  it("keeps both authors' concurrent appends instead of one overwriting the other", () => {
    const base = createSignalLoreDoc()
    seedSignalLore(base, { title: "T", body: "draft" })
    const baseUpdate = encodeSignalLoreDoc(base)

    const leftUpdate = replica(baseUpdate, () => [["body", "draft + left"]])
    const rightUpdate = replica(baseUpdate, () => [["body", "draft + right"]])

    const leftMerged = createSignalLoreDoc()
    applySignalLoreUpdate(leftMerged, baseUpdate)
    applySignalLoreUpdate(leftMerged, leftUpdate)
    applySignalLoreUpdate(leftMerged, rightUpdate)

    const rightMerged = createSignalLoreDoc()
    applySignalLoreUpdate(rightMerged, baseUpdate)
    applySignalLoreUpdate(rightMerged, rightUpdate)
    applySignalLoreUpdate(rightMerged, leftUpdate)

    const body = readSignalLore(leftMerged).body
    assert.ok(body.includes("draft"))
    assert.ok(body.includes("left"))
    assert.ok(body.includes("right"))
    assert.equal(signalLoreConverges(leftMerged, rightMerged), true)
  })

  it("is order-independent and idempotent, unlike last-writer-wins", () => {
    const base = createSignalLoreDoc()
    seedSignalLore(base, { title: "T", body: "start" })
    const baseUpdate = encodeSignalLoreDoc(base)
    const a = replica(baseUpdate, () => [["body", "start a"]])
    const b = replica(baseUpdate, () => [["body", "start b"]])

    const ab = createSignalLoreDoc()
    applySignalLoreUpdate(ab, mergeSignalLoreUpdates([a, b]))
    const ba = createSignalLoreDoc()
    applySignalLoreUpdate(ba, mergeSignalLoreUpdates([b, a]))
    assert.deepEqual(readSignalLore(ab), readSignalLore(ba))

    const twice = createSignalLoreDoc()
    applySignalLoreUpdate(twice, a)
    applySignalLoreUpdate(twice, a)
    applySignalLoreUpdate(twice, b)
    assert.deepEqual(readSignalLore(twice), readSignalLore(ab))
  })

  it("reports a replica that is missing operations from an update", () => {
    const base = createSignalLoreDoc()
    seedSignalLore(base, { title: "T", body: "start" })
    const baseUpdate = encodeSignalLoreDoc(base)
    const update = replica(baseUpdate, () => [["body", "moved on"]])
    const bytes = decodeSignalLoreUpdate(update)

    const behind = createSignalLoreDoc()
    applySignalLoreUpdate(behind, baseUpdate)
    assert.equal(signalLoreIsUpToDate(behind, bytes), false)
    applySignalLoreUpdate(behind, update)
    assert.equal(signalLoreIsUpToDate(behind, bytes), true)
  })
})

describe(`phase-141 no lost writes across ${CONCURRENT_WRITERS} concurrent writers`, () => {
  it("converges every co-author's edit into one draft", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)

    const updates = Array.from({ length: CONCURRENT_WRITERS }, (_, i) =>
      replica(draft.update, (current) => [["body", `${current.body} ·w${i}`]]),
    )

    const results = await Promise.all(
      updates.map((update, i) =>
        mergeSignalLoreUpdate(signal.id, update, syntheticWallet(i)),
      ),
    )

    const merged = await readSignalLoreDraft(signal.id)
    assert.equal(merged.snapshot.title, "Shared title")
    for (let i = 0; i < CONCURRENT_WRITERS; i++) {
      assert.ok(merged.snapshot.body.includes(`·w${i}`), `missing writer ${i}`)
    }
    assert.equal(merged.updateCount, CONCURRENT_WRITERS)
    assert.equal(results.every((r) => r.concurrent), true)
    assert.equal(getSignalVersionMetric("signal_crdt_merges"), CONCURRENT_WRITERS)
    assert.equal(getSignalVersionMetric("signal_version_conflicts"), 0)
  })

  it("loses nothing when updates arrive in a different order", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    const updates = Array.from({ length: CONCURRENT_WRITERS }, (_, i) =>
      replica(draft.update, (current) => [["title", `${current.title} [t${i}]`]]),
    )

    for (const [i, update] of [...updates].reverse().entries()) {
      await mergeSignalLoreUpdate(signal.id, update, syntheticWallet(i))
    }

    const merged = await readSignalLoreDraft(signal.id)
    for (let i = 0; i < CONCURRENT_WRITERS; i++) {
      assert.ok(merged.snapshot.title.includes(`[t${i}]`))
    }
  })

  it("treats a resubmitted update as a no-op, not a duplicated edit", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    const update = replica(draft.update, (current) => [["body", `${current.body} once`]])

    const first = await mergeSignalLoreUpdate(signal.id, update, syntheticWallet(0))
    assert.equal(first.concurrent, true)
    const second = await mergeSignalLoreUpdate(signal.id, update, syntheticWallet(0))
    assert.equal(second.concurrent, false)
    assert.deepEqual(second.draft.snapshot, first.draft.snapshot)
    assert.equal(second.draft.updateCount, first.draft.updateCount + 1)
  })

  it("brings a late replica fully up to date from a state-vector diff", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    const updates = Array.from({ length: 10 }, (_, i) =>
      replica(draft.update, (current) => [["body", `${current.body} ·w${i}`]]),
    )
    for (const [i, update] of updates.entries()) {
      await mergeSignalLoreUpdate(signal.id, update, syntheticWallet(i))
    }

    const late = createSignalLoreDoc()
    applySignalLoreUpdate(late, draft.update)
    assert.equal(signalLoreIsUpToDate(late, decodeSignalLoreUpdate(updates[0]!)), false)

    const sync = await readSignalLoreDraft(signal.id, encodeSignalLoreStateVector(late))
    applySignalLoreUpdate(late, sync.update)

    const server = await readSignalLoreDraft(signal.id)
    const serverDoc = createSignalLoreDoc()
    applySignalLoreUpdate(serverDoc, server.update)
    assert.deepEqual(readSignalLore(late), server.snapshot)
    assert.equal(signalLoreConverges(late, serverDoc), true)
  })
})

describe("phase-141 store durability", () => {
  it("persists the merged draft across reads", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    await mergeSignalLoreUpdate(
      signal.id,
      replica(draft.update, (current) => [["body", `${current.body} durable`]]),
      syntheticWallet(0),
    )

    const reopened = await readSignalLoreDraft(signal.id)
    assert.deepEqual(reopened.snapshot, {
      title: "Shared title",
      body: "shared body durable",
    })
  })

  it("reseeds the draft from committed lore after a commit clears it", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    await mergeSignalLoreUpdate(
      signal.id,
      replica(draft.update, (current) => [["body", `${current.body} scratch`]]),
      syntheticWallet(0),
    )

    await resetSignalLoreDraft(signal.id)
    const reseeded = await readSignalLoreDraft(signal.id)
    assert.deepEqual(reseeded.snapshot, { title: "Shared title", body: "shared body" })
    assert.equal(reseeded.updateCount, 0)
  })

  it("compacts the update tail without losing anything", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    const total = COMPACT_AFTER_UPDATES + 5
    for (let i = 0; i < total; i++) {
      await mergeSignalLoreUpdate(
        signal.id,
        replica(draft.update, (current) => [["body", `${current.body} ${i}`]]),
        syntheticWallet(i),
      )
    }

    const stats = getSignalLoreDraftStats(signal.id)
    assert.equal(stats.updateCount, total)
    assert.ok(stats.tailRows <= COMPACT_AFTER_UPDATES)

    const merged = await readSignalLoreDraft(signal.id)
    for (let i = 0; i < total; i++) {
      assert.ok(merged.snapshot.body.includes(` ${i}`))
    }
  })

  it("never writes the signal row — the draft is scratch state", async () => {
    const signal = await seedSignal("Shared title", "shared body")
    const draft = await readSignalLoreDraft(signal.id)
    await mergeSignalLoreUpdate(
      signal.id,
      replica(draft.update, (current) => [["body", `${current.body} scratch`]]),
      syntheticWallet(0),
    )

    const stored = await getSignal(signal.id)
    assert.equal(stored?.body, "shared body")
    assert.equal(stored?.version, 1)
  })
})

describe("phase-141 flag gating and validation", () => {
  it("refuses to serve a draft when the flag is off", async () => {
    process.env.FEATURE_PHASE_141 = "0"
    assert.equal(isSignalCrdtEnabled(), false)
    const signal = await seedSignal()
    await assert.rejects(() => readSignalLoreDraft(signal.id), (error: unknown) => {
      return error instanceof SignalCrdtError && error.code === "FLAG_DISABLED"
    })
    await assert.rejects(
      () => mergeSignalLoreUpdate(signal.id, "AA==", syntheticWallet(0)),
      (error: unknown) => error instanceof SignalCrdtError && error.code === "FLAG_DISABLED",
    )
  })

  it("rejects a missing signal, an empty update, and non-base64", async () => {
    const signal = await seedSignal()
    await assert.rejects(
      () => mergeSignalLoreUpdate("does-not-exist", "AA==", syntheticWallet(0)),
      (error: unknown) => error instanceof SignalCrdtError && error.code === "NOT_FOUND",
    )
    await assert.rejects(
      () => mergeSignalLoreUpdate(signal.id, "", syntheticWallet(0)),
      (error: unknown) => error instanceof SignalCrdtError && error.code === "VALIDATION_FAILED",
    )
    await assert.rejects(
      () => mergeSignalLoreUpdate(signal.id, "!!! not base64 !!!", syntheticWallet(0)),
      (error: unknown) => error instanceof SignalCrdtError && error.code === "VALIDATION_FAILED",
    )
  })

  it("rejects an oversized update rather than folding unbounded state in", async () => {
    const signal = await seedSignal()
    await assert.rejects(
      () => mergeSignalLoreUpdate(signal.id, "A".repeat(300_000), syntheticWallet(0)),
      (error: unknown) => error instanceof SignalCrdtError && error.code === "VALIDATION_FAILED",
    )
  })
})

describe("issue #207 signal_version_conflicts metric", () => {
  it("counts conflicts per surface and never labels by signal id or wallet", () => {
    recordSignalVersionConflict("edit")
    recordSignalVersionConflict("edit", { retried: true })
    recordSignalVersionConflict("put")

    const snapshot = snapshotSignalVersionMetrics()
    assert.equal(snapshot.signal_version_conflicts, 3)
    assert.equal(snapshot.bySurface.edit, 2)
    assert.equal(snapshot.bySurface.put, 1)
    assert.equal(snapshot.bySurface.reply, 0)
    assert.equal(snapshot.signal_version_conflict_retries, 1)
    assert.doesNotMatch(JSON.stringify(snapshot), /G[A-Z2-7]{20,}/)
  })

  it("tracks CRDT commit outcomes", () => {
    recordSignalCrdtCommit("committed")
    recordSignalCrdtCommit("conflicted")
    recordSignalCrdtCommit("conflicted")
    const snapshot = snapshotSignalVersionMetrics()
    assert.equal(snapshot.signal_crdt_commits, 3)
    assert.equal(snapshot.signal_crdt_commits_conflicted, 2)
    assert.equal(snapshot.crdtCommitsByOutcome.conflicted, 2)
  })

  it("resets to zero", () => {
    recordSignalVersionConflict("reply")
    resetSignalVersionMetrics()
    assert.equal(snapshotSignalVersionMetrics().signal_version_conflicts, 0)
  })
})
