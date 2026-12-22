/**
 * Prototype Yjs-over-WebSocket server for collaborative signal lore (phase-141).
 *
 * Vercel serverless cannot hold long-lived sockets, so production defaults to
 * HTTP state-vector sync in `app/api/signals/[id]/crdt/route.ts`. This
 * standalone server proves the same Yjs merge path over a real WebSocket:
 * every connected replica receives full-state updates and converges because
 * Yjs updates are commutative and idempotent.
 *
 * Wire protocol (JSON text frames):
 *   client -> server:
 *     { type: "update", update: <base64 yjs update>, wallet: <G...> }
 *     { type: "sync_request", stateVector?: <base64 state vector> }
 *   server -> client:
 *     { type: "sync", update, stateVector, snapshot, updateCount }
 *     { type: "update", update, stateVector, snapshot, updateCount, concurrent }
 *     { type: "error", error, code? }
 */
import type { AddressInfo } from "node:net"
import type { IncomingMessage } from "node:http"
import { WebSocketServer, type WebSocket } from "ws"
import {
  isSignalCrdtEnabled,
  mergeSignalLoreUpdate,
  readSignalLoreDraft,
  SignalCrdtError,
} from "@/lib/signal-crdt-store"

export type SignalCrdtWsServer = {
  wss: WebSocketServer
  port: number
  host: string
  url: string
  close: () => Promise<void>
}

export type StartSignalCrdtWsServerOptions = {
  port?: number
  host?: string
  pathPrefix?: string
}

function sendJson(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(payload))
  }
}

function signalIdFromRequest(req: IncomingMessage, prefix: string): string | null {
  try {
    const url = new URL(req.url ?? "/", "http://localhost")
    const pathname = url.pathname.replace(/\/+$/, "")
    if (!pathname.startsWith(prefix)) return null
    const id = decodeURIComponent(pathname.slice(prefix.length))
    return id.length > 0 ? id : null
  } catch {
    return null
  }
}

export async function startSignalCrdtWebSocketServer(
  options: StartSignalCrdtWsServerOptions = {},
): Promise<SignalCrdtWsServer> {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 0
  const pathPrefix = options.pathPrefix ?? "/signals/"
  const rooms = new Map<string, Set<WebSocket>>()
  const wss = new WebSocketServer({ host, port, maxPayload: 512 * 1024 })

  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve())
    wss.once("error", (error) => reject(error))
  })

  function broadcast(signalId: string, payload: unknown): void {
    const room = rooms.get(signalId)
    if (!room) return
    for (const socket of room) sendJson(socket, payload)
  }

  wss.on("connection", (socket: WebSocket, req: IncomingMessage) => {
    const signalId = signalIdFromRequest(req, pathPrefix)
    if (!signalId) {
      sendJson(socket, { type: "error", error: "Unknown signal path", code: "NOT_FOUND" })
      socket.close(1008, "unknown signal")
      return
    }
    if (!isSignalCrdtEnabled()) {
      sendJson(socket, {
        type: "error",
        error: "Collaborative lore drafting disabled (phase-141 flag off)",
        code: "FLAG_DISABLED",
      })
      socket.close(1008, "feature disabled")
      return
    }

    let room = rooms.get(signalId)
    if (!room) {
      room = new Set()
      rooms.set(signalId, room)
    }
    room.add(socket)

    socket.on("close", () => {
      const current = rooms.get(signalId)
      if (!current) return
      current.delete(socket)
      if (current.size === 0) rooms.delete(signalId)
    })

    socket.on("error", () => {
      const current = rooms.get(signalId)
      current?.delete(socket)
    })

    socket.on("message", (raw) => {
      void (async () => {
        let message: {
          type?: unknown
          update?: unknown
          wallet?: unknown
          stateVector?: unknown
        }
        try {
          message = JSON.parse(raw.toString()) as typeof message
        } catch {
          sendJson(socket, { type: "error", error: "Invalid JSON", code: "VALIDATION_FAILED" })
          return
        }

        try {
          if (message.type === "sync_request") {
            const since =
              typeof message.stateVector === "string" && message.stateVector.length > 0
                ? message.stateVector
                : undefined
            const draft = await readSignalLoreDraft(signalId, since)
            sendJson(socket, {
              type: "sync",
              update: draft.update,
              stateVector: draft.stateVector,
              snapshot: draft.snapshot,
              updateCount: draft.updateCount,
            })
            return
          }

          if (message.type === "update") {
            if (typeof message.update !== "string" || typeof message.wallet !== "string") {
              sendJson(socket, {
                type: "error",
                error: "update and wallet are required",
                code: "VALIDATION_FAILED",
              })
              return
            }
            const { draft, concurrent } = await mergeSignalLoreUpdate(
              signalId,
              message.update,
              message.wallet,
            )
            broadcast(signalId, {
              type: "update",
              update: draft.update,
              stateVector: draft.stateVector,
              snapshot: draft.snapshot,
              updateCount: draft.updateCount,
              concurrent,
            })
            return
          }

          sendJson(socket, { type: "error", error: "Unknown message type", code: "VALIDATION_FAILED" })
        } catch (error) {
          if (error instanceof SignalCrdtError) {
            sendJson(socket, { type: "error", error: error.message, code: error.code })
          } else {
            sendJson(socket, {
              type: "error",
              error: error instanceof Error ? error.message : "Unknown error",
              code: "INTERNAL_ERROR",
            })
          }
        }
      })()
    })

    // Bootstrap the newly connected replica with the current draft.
    void (async () => {
      try {
        const draft = await readSignalLoreDraft(signalId)
        sendJson(socket, {
          type: "sync",
          update: draft.update,
          stateVector: draft.stateVector,
          snapshot: draft.snapshot,
          updateCount: draft.updateCount,
        })
      } catch (error) {
        if (error instanceof SignalCrdtError) {
          sendJson(socket, { type: "error", error: error.message, code: error.code })
        } else {
          sendJson(socket, {
            type: "error",
            error: error instanceof Error ? error.message : "Unknown error",
            code: "INTERNAL_ERROR",
          })
        }
      }
    })()
  })

  const address = wss.address() as AddressInfo | null
  const boundPort = address?.port ?? port
  const url = `ws://${host}:${boundPort}`

  return {
    wss,
    port: boundPort,
    host,
    url,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of wss.clients) {
          try {
            socket.terminate()
          } catch {
            /* ignore */
          }
        }
        rooms.clear()
        wss.close(() => resolve())
      }),
  }
}
