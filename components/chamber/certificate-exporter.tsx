"use client"

import { viewerSignatureShort } from "@/lib/viewer-signature"
import { cn } from "@/lib/utils"

type Props = {
  label: string
  tokenId: number
  collectionId: number
  holder: string
  txHash?: string | null
  className?: string
}

/** Exports a plain-text, client-side certificate. Nothing is sent to a server. */
export function CertificateExporter({ label, tokenId, collectionId, holder, txHash, className }: Props) {
  const download = () => {
    const body = [
      "PHASE CERTIFICATE",
      `token_id: ${tokenId}`,
      `collection_id: ${collectionId}`,
      `holder: ${holder}`,
      `holder_signature: ${viewerSignatureShort(holder)}`,
      txHash ? `tx_hash: ${txHash}` : null,
    ]
      .filter(Boolean)
      .join("\n")
    const url = URL.createObjectURL(new Blob([body], { type: "text/plain;charset=utf-8" }))
    const a = document.createElement("a")
    a.href = url
    a.download = `phase-certificate-${collectionId}-${tokenId}.txt`
    a.click()
    URL.revokeObjectURL(url)
  }
  return (
    <button
      type="button"
      onClick={download}
      className={cn("rounded-sm border border-zinc-700 px-2 py-1 text-[10px] uppercase tracking-wider text-zinc-300 hover:border-cyan-500/50", className)}
    >
      {label}
    </button>
  )
}
