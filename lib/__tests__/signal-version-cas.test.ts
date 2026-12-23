/**
 * Optimistic concurrency checks for signal edits and replies (Issues #207/#224).
 * These tests exercise the storage transactions rather than a route-like helper,
 * so a stale writer must actually be rejected by the compare-and-swap boundary.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest"
import { Keypair } from "@stellar/stellar-sdk"
import { resetDbForTests } from "@/lib/sqlite-db"
import {
  createReply,
  createSignal,
  editSignal,
  getReplies,
  getSignal,
  parseVersionHeader,
  SignalEditError,
  VersionConflictError,
} from "@/lib/signal-store"

let dataDir = ""
let previousDataDir: string | undefined
let previousPhase82: string | undefined

beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "phase-signal-version-cas-"))
  previousDataDir = process.env.PHASE_SERVER_DATA_DIR
  previousPhase82 = process.env.FEATURE_PHASE_82
  process.env.PHASE_SERVER_DATA_DIR = dataDir
  process.env.FEATURE_PHASE_82 = "1"
})

afterAll(async () => {
  resetDbForTests()
  if (previousDataDir === undefined) delete process.env.PHASE_SERVER_DATA_DIR
  else process.env.PHASE_SERVER_DATA_DIR = previousDataDir
  if (previousPhase82 === undefined) delete process.env.FEATURE_PHASE_82
  else process.env.FEATURE_PHASE_82 = previousPhase82
  await rm(dataDir, { recursive: true, force: true })
})

const CONCURRENCY = 50

async function makeSignal(title: string) {
  const author = Keypair.random().publicKey()
  return createSignal({
    author_wallet: author,
    author_display: "Author",
    channel: "general",
    title,
    body: "Body",
    upvotes: [],
    signature: "sig",
  })
}

function replyData(signalId: string, index: number) {
  return {
    signal_id: signalId,
    author_wallet: Keypair.random().publicKey(),
    author_display: `Replier ${index}`,
    body: `Reply ${index}`,
    upvotes: [],
    signature: `sig-${index}`,
  }
}

describe("signal version compare-and-swap", () => {
  beforeEach(() => resetDbForTests())

  it("parses quoted and bare ETags and rejects invalid versions", () => {
    assert.equal(parseVersionHeader('"3"'), 3)
    assert.equal(parseVersionHeader("3"), 3)
    for (const invalid of ["*", "0", "1.5", "abc", 'W/"3"']) {
      assert.equal(parseVersionHeader(invalid), null)
    }
  })

  it(`${CONCURRENCY} concurrent edits against one version produce one winner and no silent overwrite`, async () => {
    const signal = await makeSignal("Concurrent edit")
    const attempts = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, (_, index) =>
        editSignal(
          signal.id,
          signal.author_wallet,
          { body: `Body edit-${index}` },
          signal.version,
        ),
      ),
    )

    const won = attempts.filter((result) => result.status === "fulfilled")
    const rejected = attempts.filter((result) => result.status === "rejected")
    assert.equal(won.length, 1)
    assert.equal(rejected.length, CONCURRENCY - 1)
    assert.ok(
      rejected.every(
        (result) =>
          result.status === "rejected" &&
          result.reason instanceof SignalEditError &&
          result.reason.code === "CONFLICT",
      ),
    )

    const stored = await getSignal(signal.id)
    assert.ok(stored)
    assert.equal(stored.version, signal.version + 1)
    assert.match(stored.body, /^Body edit-\d+$/)
  })

  it("rejects replies submitted against a parent version that has since changed", async () => {
    const signal = await makeSignal("Stale reply")
    await editSignal(
      signal.id,
      signal.author_wallet,
      { body: "Updated body" },
      signal.version,
    )

    const attempts = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, (_, index) =>
        createReply(replyData(signal.id, index), signal.version),
      ),
    )
    assert.ok(attempts.every((result) => result.status === "rejected"))
    assert.ok(
      attempts.every(
        (result) =>
          result.status === "rejected" &&
          result.reason instanceof VersionConflictError &&
          result.reason.currentVersion === signal.version + 1,
      ),
    )
    assert.equal((await getReplies(signal.id)).length, 0)
  })

  it("allows independent replies composed against the same unchanged parent version", async () => {
    const signal = await makeSignal("Concurrent replies")
    const replies = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, index) =>
        createReply(replyData(signal.id, index), signal.version),
      ),
    )

    assert.equal(replies.length, CONCURRENCY)
    assert.equal((await getReplies(signal.id)).length, CONCURRENCY)
  })
})