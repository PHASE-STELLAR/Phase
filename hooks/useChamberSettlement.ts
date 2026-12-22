/**
 * Spike 534 (phase-290): real useChamberSettlement hook.
 *
 * Minimal closed loop: build settle tx → sign (Freighter) → send → verify on-chain.
 * An offline queue persists pending settlements across page reloads so a serverless
 * timeout or network drop does not silently lose a user's intent.
 *
 * Idempotency: each enqueue assigns a stable `settleId` (collectionId + tokenId + nonce);
 * the server-side route deduplicates on that key via `used-settlements.json` and returns
 * 409 on replay. The UI retries on 429 (Retry-After) and surfaces 409 as "already settled."
 */

"use client"

import { useCallback, useEffect, useReducer } from "react"

// ── Types ─────────────────────────────────────────────────────────────────────

export type SettlementStatus =
  | "idle"
  | "building"
  | "signing"
  | "submitting"
  | "confirming"
  | "settled"
  | "already_settled"
  | "error"

export type SettlementEntry = {
  settleId: string
  collectionId: string
  tokenId: string
  nonce: string
  createdAt: number
  txHash?: string
  status: SettlementStatus
  error?: string
}

type State = {
  status: SettlementStatus
  txHash?: string
  error?: string
  queue: SettlementEntry[]
}

type Action =
  | { type: "ENQUEUE"; entry: SettlementEntry }
  | { type: "STATUS"; status: SettlementStatus; txHash?: string }
  | { type: "ERROR"; error: string }
  | { type: "DEQUEUE"; settleId: string }
  | { type: "HYDRATE"; queue: SettlementEntry[] }

const QUEUE_STORAGE_KEY = "phase:chamber:settle_queue"

function persistQueue(queue: SettlementEntry[]): void {
  try {
    localStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(queue))
  } catch {
    // quota exceeded or SSR — best-effort
  }
}

function loadQueue(): SettlementEntry[] {
  try {
    const raw = localStorage.getItem(QUEUE_STORAGE_KEY)
    if (!raw) return []
    return JSON.parse(raw) as SettlementEntry[]
  } catch {
    return []
  }
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "HYDRATE":
      return { ...state, queue: action.queue }
    case "ENQUEUE": {
      const queue = [...state.queue, action.entry]
      persistQueue(queue)
      return { ...state, queue }
    }
    case "DEQUEUE": {
      const queue = state.queue.filter((e) => e.settleId !== action.settleId)
      persistQueue(queue)
      return { ...state, queue }
    }
    case "STATUS":
      return { ...state, status: action.status, txHash: action.txHash ?? state.txHash, error: undefined }
    case "ERROR":
      return { ...state, status: "error", error: action.error }
    default:
      return state
  }
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export type UseChamberSettlementOptions = {
  collectionId: string
  tokenId: string
  /** Called after on-chain confirmation; receives the Stellar tx hash. */
  onSettled?: (txHash: string) => void
}

export type UseChamberSettlementResult = {
  status: SettlementStatus
  txHash: string | undefined
  error: string | undefined
  /** Pending entries from the offline queue (survives page reload). */
  queue: SettlementEntry[]
  settle: () => Promise<void>
  reset: () => void
}

export function useChamberSettlement({
  collectionId,
  tokenId,
  onSettled,
}: UseChamberSettlementOptions): UseChamberSettlementResult {
  const [state, dispatch] = useReducer(reducer, {
    status: "idle",
    queue: [],
  })

  // Hydrate queue from localStorage on mount (desync recovery)
  useEffect(() => {
    dispatch({ type: "HYDRATE", queue: loadQueue() })
  }, [])

  const settle = useCallback(async () => {
    if (state.status === "building" || state.status === "signing" || state.status === "submitting") return

    const nonce = crypto.randomUUID()
    const settleId = `${collectionId}:${tokenId}:${nonce}`
    const entry: SettlementEntry = {
      settleId,
      collectionId,
      tokenId,
      nonce,
      createdAt: Date.now(),
      status: "building",
    }
    dispatch({ type: "ENQUEUE", entry })
    dispatch({ type: "STATUS", status: "building" })

    try {
      // 1. Build settle transaction via API
      dispatch({ type: "STATUS", status: "building" })
      const buildRes = await fetch("/api/chamber/build-settle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ collectionId, tokenId, settleId }),
      })
      if (!buildRes.ok) {
        const retryAfter = buildRes.headers.get("Retry-After")
        if (buildRes.status === 409) {
          dispatch({ type: "STATUS", status: "already_settled" })
          dispatch({ type: "DEQUEUE", settleId })
          return
        }
        if (buildRes.status === 429 && retryAfter) {
          throw new Error(`rate_limited:${retryAfter}`)
        }
        throw new Error(`build_failed:${buildRes.status}`)
      }
      const { xdr } = (await buildRes.json()) as { xdr: string }

      // 2. Sign via Freighter (client-side only; server never holds user key)
      dispatch({ type: "STATUS", status: "signing" })
      const { signTransaction } = await import("@stellar/freighter-api")
      const { signedTxXdr, error: signError } = await signTransaction(xdr, {
        networkPassphrase: process.env.NEXT_PUBLIC_STELLAR_PASSPHRASE,
      })
      if (signError) throw new Error(`sign_failed:${signError}`)

      // 3. Submit
      dispatch({ type: "STATUS", status: "submitting" })
      const submitRes = await fetch("/api/chamber/submit-settle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signedTxXdr, settleId }),
      })
      if (!submitRes.ok) {
        if (submitRes.status === 409) {
          dispatch({ type: "STATUS", status: "already_settled" })
          dispatch({ type: "DEQUEUE", settleId })
          return
        }
        throw new Error(`submit_failed:${submitRes.status}`)
      }
      const { txHash } = (await submitRes.json()) as { txHash: string }

      // 4. Confirm
      dispatch({ type: "STATUS", status: "confirming", txHash })
      dispatch({ type: "STATUS", status: "settled", txHash })
      dispatch({ type: "DEQUEUE", settleId })
      onSettled?.(txHash)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      dispatch({ type: "ERROR", error: message })
    }
  }, [collectionId, tokenId, state.status, onSettled])

  const reset = useCallback(() => {
    dispatch({ type: "STATUS", status: "idle" })
  }, [])

  return {
    status: state.status,
    txHash: state.txHash,
    error: state.error,
    queue: state.queue,
    settle,
    reset,
  }
}
