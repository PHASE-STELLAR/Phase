"use client"

import { useCallback, type Dispatch, type SetStateAction } from "react"
import { toast } from "sonner"
import { albedoImplicitTxAllowed, isAlbedoSelectedInKit } from "@/lib/albedo-intent-client"
import { isXBullSelected } from "@/lib/xbull-adapter"
import { isHardwareWalletSelected, signTransaction } from "@/lib/stellar-wallet-kit"
import { buildClassicTrustlineTransactionXdr, parseSignedTxXdr } from "@/lib/classic-liq"
import { pickCopy } from "@/lib/phase-copy"
import { NETWORK_PASSPHRASE } from "@/lib/phase-protocol"
import { albedoRetiredSignMessage, isAlbedoRetired } from "@/lib/albedo-sunset"
import type { Props, RewardFlowPhase, ClassicLiqApiWallet } from "@/components/faucet/types"

export function useClassicTrustlineForReward({ address, lang, onNarrativeLog, setRewardFlowPhase, normalizeToastError }: {
  address: Props["address"]
  lang: string
  onNarrativeLog: Props["onNarrativeLog"]
  setRewardFlowPhase: Dispatch<SetStateAction<RewardFlowPhase>>
  normalizeToastError: (message: string) => string
}) {
  const ensureClassicTrustlineForReward = useCallback(async (): Promise<boolean> => {
    if (!address) return true
    const chamber = pickCopy(lang).chamber
    const L = chamber.logs
    let classic: ClassicLiqApiWallet
    try {
      const cr = await fetch(
        `/api/classic-liq?walletAddress=${encodeURIComponent(address)}`,
        { cache: "no-store" },
      )
      classic = (await cr.json().catch(() => ({}))) as ClassicLiqApiWallet
    } catch {
      return true
    }
    const canRunTrustlineFlow =
      Boolean(classic.asset) && (classic.enabled || Boolean(classic.trustlineFlowAvailable))
    if (!canRunTrustlineFlow) return true
    const asset = classic.asset
    if (!asset) return true
    const hasTrustline = Boolean(classic.status?.hasTrustline)
    if (hasTrustline) return true
    if (!classic.status?.accountExists) {
      onNarrativeLog?.(L.classicTrustlineAccountMissing)
      toast.error(chamber.rewardsTrustlineAccountMissing)
      return false
    }
    onNarrativeLog?.(L.classicTrustlineEstablishing)
    if (isXBullSelected()) {
      onNarrativeLog?.("xBull: Confirm trustline in extension/web")
    } else if (isHardwareWalletSelected()) {
      onNarrativeLog?.("Ledger: Review and confirm trustline on hardware device screen")
    } else {
      onNarrativeLog?.(L.classicTrustlineFreighter)
    }

    setRewardFlowPhase("trustline")

    try {
      // Spike 626: retired Albedo never reaches the implicit-session probe.
      if (isAlbedoSelectedInKit() && isAlbedoRetired()) {
        const retiredMsg = albedoRetiredSignMessage()
        onNarrativeLog?.(retiredMsg)
        toast.error(retiredMsg)
        return false
      }
      if (isAlbedoSelectedInKit() && !(await albedoImplicitTxAllowed(address))) {
        onNarrativeLog?.(chamber.rewardsTrustlineAlbedoImplicitRequired)
        toast.error(chamber.rewardsTrustlineAlbedoImplicitRequired)
        return false
      }
      const trustTx = await buildClassicTrustlineTransactionXdr(address, asset)
      const signResult = await signTransaction(trustTx, {
        networkPassphrase: NETWORK_PASSPHRASE,
        address,
      })
      if (signResult.error) {
        onNarrativeLog?.(L.classicTrustlineRejected)
        toast.error(chamber.rewardsTrustlineRejectedToast)
        return false
      }
      const signedXdr = parseSignedTxXdr(signResult)
      if (!signedXdr) {
        onNarrativeLog?.(L.classicTrustlineRejected)
        toast.error(chamber.rewardsTrustlineRejectedToast)
        return false
      }
      const submitRes = await fetch("/api/classic-liq/trustline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signedXdr }),
      })
      const submitData = (await submitRes.json().catch(() => ({}))) as { error?: string }
      if (!submitRes.ok) {
        const msg = submitData.error || `HTTP ${submitRes.status}`
        onNarrativeLog?.(`${L.faucetFailPrefix} ${msg}`)
        toast.error(normalizeToastError(msg))
        return false
      }
      onNarrativeLog?.(L.classicTrustlineConfirmed)
      return true
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      onNarrativeLog?.(`${L.faucetFailPrefix} ${msg}`)
      toast.error(normalizeToastError(msg))
      return false
    } finally {
      setRewardFlowPhase("idle")
    }
  }, [address, lang, normalizeToastError, onNarrativeLog])
  return ensureClassicTrustlineForReward
}
