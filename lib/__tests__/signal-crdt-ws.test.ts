import { describe, it, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import WebSocket from "ws"
import { createSignal, type Signal } from "@/lib/signal-store"
import {
  applySignalLoreUpdate,
  captureSignalLoreEdit,
  createSignalLoreDoc,
  readSignalLore,
} from "@/lib/signal-crdt"
import {
  mergeSignalLoreUpdate,
  readSignalLoreDraft,
} from "@/lib/signal-crdt-store"
import {
  startSignalCrdtWebSocketServer,
  type SignalCrdtWsServer,
} from "@/lib/signal-crdt-ws-server"
import { resetSignalVersionMetrics } from "@/lib/signal-version-metrics"

const CONCURRENT_WRITERS = 50

let dataDir: string
let previousDataDir: string | undefined
let previousFlag: string | undefined
let previousBackend: string | undefined
let server: SignalCrdtWsServer | null = null

beforeEach(async () => {
  resetSignalVersionMetrics()
  dataDir = await mkdtemp(path.join(os.tmpdir(), "phase-signal-crdt-ws-"))
  previousDataDir = process.env.PHASE_SERVER_DATA_DIR
  process.env.PHASE_SERVER_DATA_DIR = dataDir
  previousFlag = process.env.FEATURE_PHASE_141
  process.env.FEATURE_PHASE_141 = "1"
  previousBackend = process.env.SIGNAL_STORE_BACKEND
  process.env.SIGNAL_STORE_BACKEND = "json"
})

afterEach(async () => {
  if (server) {
    await server.close()
    server = null
  }
  if (previousFlag === undefined) delete process.env.FEATURE_PHASE_141
  else process.env.FEATURE_PHASE_141 = previousFlag
  if (previousBackend === undefined) delete process.env.SIGNAL_STORE_BACKEND
  else process.env.SIGNAL_STORE_BACKEND = previousBackend
  if (previousDataDir === undefined) delete process.env.PHASE_SERVER_DATA_DIR
  else process.env.PHASE_SERVER_DATA_DIR = previousDataDir
  await rm(dataDir, { recursive: true, force: true })
})

function walletFor(i: number): string {
  return `G${String(i).padStart(55, "B")}`
}

function seedSignal(): Promise<Signal> {
  return createSignal({
    author_wallet: walletFor(999),
    author_display: "author",
    channel: "general",
    title: "WS title",
    body: "ws base",
    upvotes: [],
    signature: "sig",
  })
}

type ServerFrame = {
  type?: string
  update?: string
  snapshot?: { title: string; body: string }
  updateCount?: number
  concurrent?: boolean
  error?: string
  code?: string
}

type TestClient = {
  ws: WebSocket
  frames: ServerFrame[]
  waitFor: (predicate: (frame: ServerFrame) => boolean, timeoutMs?: number) => Promise<ServerFrame>
  nextFrame: (timeoutMs?: number) => Promise<ServerFrame>
}

function connectClient(url: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const frames: ServerFrame[] = []
    const waiters: Array<{
      predicate: (frame: ServerFrame) => boolean
      resolve: (frame: ServerFrame) => void
    }> = []
    const pending: ServerFrame[] = []

    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as ServerFrame
      frames.push(frame)
      for (let i = 0; i < waiters.length; i++) {
        const waiter = waiters[i]!
        if (waiter.predicate(frame)) {
          waiters.splice(i, 1)
          waiter.resolve(frame)
          return
        }
      }
      pending.push(frame)
    })

    ws.once("open", () => {
      const waitFor = (
        predicate: (frame: ServerFrame) => boolean,
        timeoutMs = 10_000,
      ): Promise<ServerFrame> => {
        for (let i = 0; i < pending.length; i++) {
          if (predicate(pending[i]!)) {
            const [frame] = pending.splice(i, 1)
            return Promise.resolve(frame!)
          }
        }
        return new Promise((res, rej) => {
          const entry = {
            predicate,
            resolve: (frame: ServerFrame) => {
              clearTimeout(timer)
              res(frame)
            },
          }
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(entry)
            if (idx >= 0) waiters.splice(idx, 1)
            rej(new Error("Timed out waiting for WebSocket frame"))
          }, timeoutMs)
          waiters.push(entry)
        })
      }
      resolve({
        ws,
        frames,
        waitFor,
        nextFrame: (timeoutMs) => waitFor(() => true, timeoutMs),
      })
    })
    ws.once("error", reject)
  })
}

function allTokensIn(frame: ServerFrame): boolean {
  if (!frame.snapshot?.body) return false
  for (let i = 0; i < CONCURRENT_WRITERS; i++) {
    if (!frame.snapshot.body.includes(`·ws${i}`)) return false
  }
  return true
}

describe("phase-141 Yjs WebSocket prototype", () => {
  it("broadcasts and converges edits from 50 connected clients on one signal", async () => {
    const signal = await seedSignal()
    const base = await readSignalLoreDraft(signal.id)
    server = await startSignalCrdtWebSocketServer({ port: 0 })
    const roomUrl = `${server.url}/signals/${encodeURIComponent(signal.id)}`

    const clients = await Promise.all(
      Array.from({ length: CONCURRENT_WRITERS }, () => connectClient(roomUrl)),
    )
    try {
      // Every client boots from the seeded draft.
      for (const client of clients) {
        const sync = await client.waitFor((f) => f.type === "sync")
        assert.equal(sync.snapshot?.title, "WS title")
        assert.equal(sync.snapshot?.body, "ws base")
      }

      const finalBroadcast = Promise.all(
        clients.map((client) => client.waitFor(allTokensIn)),
      )

      clients.forEach((client, i) => {
        const doc = createSignalLoreDoc()
        applySignalLoreUpdate(doc, base.update)
        const update = captureSignalLoreEdit(
          doc,
          "body",
          `${readSignalLore(doc).body} ·ws${i}`,
        )
        assert.ok(update)
        client.ws.send(
          JSON.stringify({ type: "update", update, wallet: walletFor(i) }),
        )
      })

      await finalBroadcast
      const merged = await readSignalLoreDraft(signal.id)
      assert.equal(merged.snapshot.title, "WS title")
      for (let i = 0; i < CONCURRENT_WRITERS; i++) {
        assert.ok(merged.snapshot.body.includes(`·ws${i}`), `missing ws writer ${i}`)
      }
      assert.equal(merged.updateCount, CONCURRENT_WRITERS)

      // A late joiner bootstraps to the converged draft in one sync frame.
      const late = await connectClient(roomUrl)
      try {
        const frame = await late.waitFor((f) => f.type === "sync")
        assert.equal(frame.snapshot?.title, "WS title")
        for (let i = 0; i < CONCURRENT_WRITERS; i++) {
          assert.ok(frame.snapshot?.body.includes(`·ws${i}`))
        }
      } finally {
        late.ws.close()
      }
    } finally {
      for (const client of clients) client.ws.close()
    }
  })

  it("rejects connections when the phase-141 flag is off", async () => {
    const signal = await seedSignal()
    server = await startSignalCrdtWebSocketServer({ port: 0 })
    process.env.FEATURE_PHASE_141 = "0"
    const client = await connectClient(`${server.url}/signals/${signal.id}`)
    try {
      const frame = await client.waitFor((f) => f.type === "error")
      assert.equal(frame.code, "FLAG_DISABLED")
    } finally {
      client.ws.close()
    }
  })

  it("answers a state-vector sync request with only missing operations", async () => {
    const signal = await seedSignal()
    const base = await readSignalLoreDraft(signal.id)
    const update = (() => {
      const doc = createSignalLoreDoc()
      applySignalLoreUpdate(doc, base.update)
      return captureSignalLoreEdit(doc, "body", `${readSignalLore(doc).body} extra`)
    })()
    assert.ok(update)
    await mergeSignalLoreUpdate(signal.id, update, walletFor(0))

    server = await startSignalCrdtWebSocketServer({ port: 0 })
    const client = await connectClient(
      `${server.url}/signals/${encodeURIComponent(signal.id)}`,
    )
    try {
      await client.waitFor((f) => f.type === "sync")
      client.ws.send(
        JSON.stringify({
          type: "sync_request",
          stateVector: base.stateVector,
        }),
      )
      const diff = await client.waitFor((f) => f.type === "sync")
      const behind = createSignalLoreDoc()
      applySignalLoreUpdate(behind, base.update)
      assert.deepEqual(readSignalLore(behind), { title: "WS title", body: "ws base" })
      applySignalLoreUpdate(behind, diff.update!)
      assert.deepEqual(readSignalLore(behind), {
        title: "WS title",
        body: "ws base extra",
      })
    } finally {
      client.ws.close()
    }
  })
})
