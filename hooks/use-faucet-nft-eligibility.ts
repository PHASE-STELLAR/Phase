"use client"

import { useEffect, useState } from "react"
import { pickCopy } from "@/lib/phase-copy"
import type { Props } from "@/components/faucet/types"

export type NftCollectEligibility = { status: "loading" } | { status: "ready"; viewerIsOwner: boolean; onChainOwner: string } | { status: "error"; message: string } | null

export function useFaucetNftEligibility({ address, freighterNftCollect, lang }: { address: Props["address"]; freighterNftCollect: Props["freighterNftCollect"]; lang: string }) {
  const [nftCollectEligibility, setNftCollectEligibility] = useState<NftCollectEligibility>(null)
  useEffect(() => {
    if (!helpOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHelpOpen(false)
    }
    window.addEventListener("keydown", onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      window.removeEventListener("keydown", onKey)
      document.body.style.overflow = prev
    }
  }, [helpOpen])

  const loadStatus = useCallback(async () => {
    const query = address ? `?walletAddress=${encodeURIComponent(address)}` : ""
    const res = await fetch(`/api/faucet${query}`, { cache: "no-store" })
    const data = (await res.json().catch(() => ({}))) as FaucetStatusResponse
    if (!res.ok) throw new Error("Unable to load faucet status")
    setStatus(data)
  }, [address])

  useEffect(() => {
    void loadStatus().catch(() => setStatus({ enabled: false }))
  }, [loadStatus])

  useEffect(() => {
    if (!address || !freighterNftCollect) {
      setNftCollectEligibility(null)
      return
    }
    let cancelled = false
    setNftCollectEligibility({ status: "loading" })
    ;(async () => {
      const c = pickCopy(lang).chamber
      const maxAttempts = 5
      const delayMs = 550
      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (cancelled) return
          if (attempt > 0) await new Promise((r) => setTimeout(r, delayMs))
          const vr = await fetch("/api/phase-nft/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tokenId: freighterNftCollect.tokenId,
              walletAddress: address,
            }),
            cache: "no-store",
          })
          const vd = (await vr.json().catch(() => ({}))) as {
            ok?: boolean
            owner?: string
            viewerIsOwner?: boolean
            code?: string
            detail?: string
            error?: string
          }
          if (cancelled) return
          if (vr.ok) {
            const owner = typeof vd.owner === "string" ? vd.owner.trim() : ""
            if (!owner) {
              setNftCollectEligibility({
                status: "error",
                message: lang === "es" ? "Sin propietario on-chain." : "Missing on-chain owner.",
              })
              return
            }
            setNftCollectEligibility({
              status: "ready",
              viewerIsOwner: Boolean(vd.viewerIsOwner),
              onChainOwner: owner,
            })
            return
          }
          const isNotMinted = vd.code === "NFT_NOT_MINTED"
          if (isNotMinted && attempt + 1 < maxAttempts) continue
          const msg =
            isNotMinted
              ? c.rewardsNftCollectVerifyNotMintedYet
              : vd.detail || vd.error || `HTTP ${vr.status}`
          setNftCollectEligibility({ status: "error", message: msg })
          return
        }
      } catch (e) {
        if (cancelled) return
        const msg = e instanceof Error ? e.message : String(e)
        setNftCollectEligibility({ status: "error", message: msg })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [address, freighterNftCollect, lang])
  return nftCollectEligibility
}
