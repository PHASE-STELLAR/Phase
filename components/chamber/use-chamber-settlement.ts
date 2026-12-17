"use client"

import { useCallback, useState } from "react"
import { signTransaction } from "@/lib/stellar-wallet-kit"
import {
  NETWORK_PASSPHRASE,
  buildSettleTransaction,
  getTransactionResult,
  sendTransaction,
} from "@/lib/phase-protocol"

export type SettlementStage = "idle" | "building" | "signing" | "submitting" | "confirming" | "done"
export type SettlementStatus = "idle" | "busy" | "error" | "done"

export type SettlementParams = {
  signerAddress: string
  priceStroops: string
  collectionId: number
  invoiceId?: number
}

export type SettlementHooks = {
  onStage?: (stage: SettlementStage, detail?: { hash?: string }) => void
  /** Map a confirmation failure to a friendlier error; return null to rethrow the original. */
  translateConfirmError?: (message: string) => Error | null
}

/** Build → sign (client-side wallet only) → submit → confirm a PHASE `settle` transaction. */
export async function runSettlement(params: SettlementParams, hooks: SettlementHooks = {}): Promise<{ hash: string }> {
  const { onStage, translateConfirmError } = hooks
  const invoiceId = params.invoiceId ?? Math.floor(Math.random() * 1_000_000)

  onStage?.("building")
  const envelope = await buildSettleTransaction(params.signerAddress, params.priceStroops, invoiceId, params.collectionId)

  onStage?.("signing")
  const signResult = await signTransaction(envelope, {
    networkPassphrase: NETWORK_PASSPHRASE,
    address: params.signerAddress,
  })
  if (signResult.error) throw new Error(signResult.error.message || "SIGN_FAIL")
  const signedXdr =
    (signResult as { signedTxXdr?: string }).signedTxXdr || (signResult as { signedTransaction?: string }).signedTransaction
  if (!signedXdr) throw new Error("NO_SIGNED_XDR")

  onStage?.("submitting")
  const sent = await sendTransaction(signedXdr)
  const hash = String(sent.hash)

  onStage?.("confirming", { hash })
  try {
    await getTransactionResult(hash)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw translateConfirmError?.(msg) ?? e
  }

  onStage?.("done", { hash })
  return { hash }
}

export function useChamberSettlement() {
  const [stage, setStage] = useState<SettlementStage>("idle")
  const [status, setStatus] = useState<SettlementStatus>("idle")
  const [hash, setHash] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reset = useCallback(() => {
    setStage("idle")
    setStatus("idle")
    setHash(null)
    setError(null)
  }, [])

  const settle = useCallback(async (params: SettlementParams, hooks: SettlementHooks = {}) => {
    setStatus("busy")
    setError(null)
    setHash(null)
    try {
      const out = await runSettlement(params, {
        ...hooks,
        onStage: (s, d) => {
          setStage(s)
          if (d?.hash) setHash(d.hash)
          hooks.onStage?.(s, d)
        },
      })
      setStatus("done")
      return out
    } catch (e) {
      setStatus("error")
      setError(e instanceof Error ? e.message : String(e))
      throw e
    }
  }, [])

  return { stage, status, hash, error, settle, reset }
}
