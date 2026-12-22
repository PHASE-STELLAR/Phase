import { describe, it, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { NextRequest } from "next/server"
import { Keypair } from "@stellar/stellar-sdk"
import {
  GET as getSignalRoute,
  PUT as putSignalRoute,
  POST as postUpvoteRoute,
} from "@/app/api/signals/[id]/route"
import { POST as postReplyRoute } from "@/app/api/signals/[id]/replies/route"
import {
  GET as getCrdtRoute,
  POST as postCrdtRoute,
} from "@/app/api/signals/[id]/crdt/route"
import { GET as getMetricsRoute } from "@/app/api/metrics/route"
import { GET as getHistoryRoute } from "@/app/api/signals/[id]/history/route"
import { createSignal, getSignal, type Signal } from "@/lib/signal-store"
import {
  captureSignalLoreEdit,
  createSignalLoreDoc,
  applySignalLoreUpdate,
  encodeSignalLoreStateVector,
  readSignalLore,
} from "@/lib/signal-crdt"
import { readSignalLoreDraft } from "@/lib/signal-crdt-store"
import {
  getSignalVersionMetric,
  resetSignalVersionMetrics,
} from "@/lib/signal-version-metrics"

let dataDir: string
let previousDataDir: string | undefined
let previousFlag: string | undefined
let previousBackend: string | undefined
let authorWallet: string
let otherWallet: string

beforeEach(async () => {
  resetSignalVersionMetrics()
  dataDir = await mkdtemp(path.join(os.tmpdir(), "phase-signal-api-"))
  previousDataDir = process.env.PHASE_SERVER_DATA_DIR
  process.env.PHASE_SERVER_DATA_DIR = dataDir
  previousFlag = process.env.FEATURE_PHASE_141
  process.env.FEATURE_PHASE_141 = "1"
  previousBackend = process.env.SIGNAL_STORE_BACKEND
  process.env.SIGNAL_STORE_BACKEND = "json"
  authorWallet = Keypair.random().publicKey()
  otherWallet = Keypair.random().publicKey()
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

async function seedSignal(): Promise<Signal> {
  return createSignal({
    author_wallet: authorWallet,
    author_display: "Author",
    channel: "general",
    title: "Original title",
    body: "Original body",
    upvotes: [],
    signature: "sig",
  })
}

function makeRequest(
  url: string,
  method: string,
  init: { headers?: Record<string, string>; body?: unknown } = {},
): NextRequest {
  const headers = new Headers(init.headers)
  if (init.body !== undefined) headers.set("content-type", "application/json")
  return new NextRequest(url, {
    method,
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

function params(id: string) {
  return { params: Promise.resolve({ id }) }
}

describe("signal API optimistic concurrency contract", () => {
  it("publishes the version as an ETag on GET", async () => {
    const signal = await seedSignal()
    const res = await getSignalRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}`, "GET"),
      params(signal.id),
    )
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("etag"), '"1"')
    const body = (await res.json()) as { current_version: number; signal: Signal }
    assert.equal(body.current_version, 1)
    assert.equal(body.signal.version, 1)
    assert.deepEqual(body.signal.vector_clock, { [authorWallet]: 1 })
  })

  it("requires If-Match on PUT and rejects malformed values", async () => {
    const signal = await seedSignal()
    const url = `http://localhost/api/signals/${signal.id}`

    const missing = await putSignalRoute(
      makeRequest(url, "PUT", {
        body: { wallet: authorWallet, title: "New", body: "New body" },
      }),
      params(signal.id),
    )
    assert.equal(missing.status, 428)
    assert.equal(((await missing.json()) as { code: string }).code, "IF_MATCH_REQUIRED")

    for (const bad of ["*", "abc", "0", '"1.5"']) {
      const res = await putSignalRoute(
        makeRequest(url, "PUT", {
          headers: { "If-Match": bad },
          body: { wallet: authorWallet, title: "New", body: "New body" },
        }),
        params(signal.id),
      )
      assert.equal(res.status, 400, `If-Match ${bad} should be invalid`)
      assert.equal(((await res.json()) as { code: string }).code, "INVALID_IF_MATCH")
    }
    assert.equal((await getSignal(signal.id))?.version, 1)
  })

  it("applies an If-Match-guarded PUT, snapshots history, and returns 409 on stale versions", async () => {
    const signal = await seedSignal()
    const url = `http://localhost/api/signals/${signal.id}`

    const forbidden = await putSignalRoute(
      makeRequest(url, "PUT", {
        headers: { "If-Match": '"1"' },
        body: { wallet: otherWallet, title: "Hijack", body: "Nope" },
      }),
      params(signal.id),
    )
    assert.equal(forbidden.status, 403)

    const ok = await putSignalRoute(
      makeRequest(url, "PUT", {
        headers: { "If-Match": '"1"' },
        body: { wallet: authorWallet, title: "New title", body: "New body" },
      }),
      params(signal.id),
    )
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get("etag"), '"2"')
    const okBody = (await ok.json()) as { signal: Signal; version: { version: number } }
    assert.equal(okBody.signal.version, 2)
    assert.equal(okBody.signal.title, "New title")
    assert.equal(okBody.version.version, 2)

    const stale = await putSignalRoute(
      makeRequest(url, "PUT", {
        headers: { "If-Match": '"1"' },
        body: { wallet: authorWallet, title: "Clobber", body: "Stale write" },
      }),
      params(signal.id),
    )
    assert.equal(stale.status, 409)
    assert.equal(stale.headers.get("etag"), '"2"')
    const staleBody = (await stale.json()) as {
      code: string
      current_version: number
    }
    assert.equal(staleBody.code, "CONFLICT")
    assert.equal(staleBody.current_version, 2)
    assert.equal((await getSignal(signal.id))?.body, "New body")
    assert.ok(getSignalVersionMetric("signal_version_conflicts") >= 1)

    const historyRes = await getHistoryRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}/history`, "GET"),
      params(signal.id),
    )
    assert.equal(historyRes.status, 200)
    const history = (await historyRes.json()) as {
      versions: Array<{ version: number; title: string }>
      current_version: number
    }
    assert.equal(history.current_version, 2)
    assert.equal(history.versions.length, 1)
    assert.equal(history.versions[0]!.title, "Original title")
  })

  it("requires parent_version on reply POST and rejects replies composed against stale parents", async () => {
    const signal = await seedSignal()
    const url = `http://localhost/api/signals/${signal.id}/replies`

    const missing = await postReplyRoute(
      makeRequest(url, "POST", {
        body: { body: "hello", wallet: otherWallet, signature: "sig" },
      }),
      params(signal.id),
    )
    assert.equal(missing.status, 428)
    assert.equal(((await missing.json()) as { code: string }).code, "PARENT_VERSION_REQUIRED")

    const then = await putSignalRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}`, "PUT", {
        headers: { "If-Match": '"1"' },
        body: { wallet: authorWallet, title: "Moved", body: "Moved body" },
      }),
      params(signal.id),
    )
    assert.equal(then.status, 200)

    const stale = await postReplyRoute(
      makeRequest(url, "POST", {
        body: {
          body: "stale reply",
          wallet: otherWallet,
          signature: "sig",
          parent_version: 1,
        },
      }),
      params(signal.id),
    )
    assert.equal(stale.status, 409)
    assert.equal(stale.headers.get("etag"), '"2"')
    assert.equal(
      ((await stale.json()) as { current_version: number }).current_version,
      2,
    )

    const accepted = await postReplyRoute(
      makeRequest(url, "POST", {
        body: {
          body: "fresh reply",
          wallet: otherWallet,
          signature: "sig",
          parent_version: 2,
        },
      }),
      params(signal.id),
    )
    assert.equal(accepted.status, 201)
    const acceptedBody = (await accepted.json()) as {
      reply: { parent_version: number; body: string }
      parent_version: number
    }
    assert.equal(acceptedBody.parent_version, 2)
    assert.equal(acceptedBody.reply.parent_version, 2)
    assert.equal(acceptedBody.reply.body, "fresh reply")
  })

  it("guards upvotes with an optional If-Match and reports 409 when stale", async () => {
    const signal = await seedSignal()
    const url = `http://localhost/api/signals/${signal.id}`
    const ok = await postUpvoteRoute(
      makeRequest(url, "POST", {
        headers: { "If-Match": '"1"' },
        body: { wallet: otherWallet, signature: "sig" },
      }),
      params(signal.id),
    )
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get("etag"), '"2"')

    const stale = await postUpvoteRoute(
      makeRequest(url, "POST", {
        headers: { "If-Match": '"1"' },
        body: { wallet: otherWallet, signature: "sig" },
      }),
      params(signal.id),
    )
    assert.equal(stale.status, 409)
    assert.equal(stale.headers.get("etag"), '"2"')
  })
})

describe("phase-141 CRDT and metrics HTTP surface", () => {
  it("syncs updates over HTTP and reports merged drafts", async () => {
    const signal = await seedSignal()
    const draft = await readSignalLoreDraft(signal.id)
    const doc = createSignalLoreDoc()
    applySignalLoreUpdate(doc, draft.update)
    const update = captureSignalLoreEdit(doc, "body", `${readSignalLore(doc).body} via http`)
    assert.ok(update)

    const post = await postCrdtRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}/crdt`, "POST", {
        body: {
          wallet: otherWallet,
          update,
          state_vector: encodeSignalLoreStateVector(doc),
        },
      }),
      params(signal.id),
    )
    assert.equal(post.status, 200)
    const merged = (await post.json()) as {
      snapshot: { title: string; body: string }
      concurrent: boolean
      version: number
    }
    assert.equal(merged.concurrent, true)
    assert.equal(merged.snapshot.body, "Original body via http")
    assert.equal(merged.version, 1)

    const get = await getCrdtRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}/crdt`, "GET"),
      params(signal.id),
    )
    assert.equal(get.status, 200)
    const fetched = (await get.json()) as {
      snapshot: { title: string; body: string }
      contributors: Array<{ wallet: string }>
    }
    assert.equal(fetched.snapshot.body, "Original body via http")
    assert.equal(fetched.contributors[0]!.wallet, otherWallet)
  })

  it("hides the CRDT route behind the flag with a rollback note", async () => {
    const signal = await seedSignal()
    process.env.FEATURE_PHASE_141 = "0"
    const res = await getCrdtRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}/crdt`, "GET"),
      params(signal.id),
    )
    assert.equal(res.status, 404)
    const body = (await res.json()) as { rollback: string }
    assert.match(body.rollback, /Rollback phase-141/)
  })

  it("commits a draft with from_draft and keeps replicas convergent on the committed text", async () => {
    const signal = await seedSignal()
    const draft = await readSignalLoreDraft(signal.id)
    const replicaA = createSignalLoreDoc()
    applySignalLoreUpdate(replicaA, draft.update)
    const updateA = captureSignalLoreEdit(replicaA, "body", `${readSignalLore(replicaA).body} draft`)
    assert.ok(updateA)
    await postCrdtRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}/crdt`, "POST", {
        body: { wallet: otherWallet, update: updateA },
      }),
      params(signal.id),
    )

    // A stale replica that has not seen the peer edit commits the newer draft.
    const committed = await putSignalRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}`, "PUT", {
        headers: { "If-Match": '"1"' },
        body: {
          wallet: authorWallet,
          title: "Original title",
          body: "Original body draft",
          from_draft: true,
        },
      }),
      params(signal.id),
    )
    assert.equal(committed.status, 200)
    const committedBody = (await committed.json()) as {
      draft: { update: string; stateVector: string }
      signal: Signal
    }
    assert.equal(committedBody.signal.version, 2)
    assert.ok(committedBody.draft.update.length > 0)

    const synced = await readSignalLoreDraft(signal.id)
    assert.equal(synced.snapshot.body, "Original body draft")

    // Stale replica B catches up from the committed draft and converges.
    const replicaB = createSignalLoreDoc()
    applySignalLoreUpdate(replicaB, draft.update)
    const diff = await readSignalLoreDraft(signal.id, encodeSignalLoreStateVector(replicaB))
    applySignalLoreUpdate(replicaB, diff.update)
    assert.deepEqual(readSignalLore(replicaB), {
      title: "Original title",
      body: "Original body draft",
    })
    assert.equal(getSignalVersionMetric("signal_crdt_commits"), 1)
  })

  it("exposes signal_version_conflicts from /api/metrics", async () => {
    const signal = await seedSignal()
    await putSignalRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}`, "PUT", {
        headers: { "If-Match": '"1"' },
        body: { wallet: authorWallet, title: "T2", body: "B2" },
      }),
      params(signal.id),
    )
    const stale = await putSignalRoute(
      makeRequest(`http://localhost/api/signals/${signal.id}`, "PUT", {
        headers: { "If-Match": '"1"' },
        body: { wallet: authorWallet, title: "T3", body: "B3" },
      }),
      params(signal.id),
    )
    assert.equal(stale.status, 409)

    const res = await getMetricsRoute(
      makeRequest("http://localhost/api/metrics", "GET"),
    )
    assert.equal(res.status, 200)
    const body = (await res.json()) as {
      metrics: { signal_version_conflicts: number; bySurface: Record<string, number> }
    }
    assert.ok(body.metrics.signal_version_conflicts >= 1)
    assert.doesNotMatch(JSON.stringify(body), new RegExp(signal.id))
  })
})
