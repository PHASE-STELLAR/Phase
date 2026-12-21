"use client"

import { useCallback, useEffect, useState } from "react"
import { toast } from "sonner"
import { albedoImplicitTxAllowed, isAlbedoSelectedInKit } from "@/lib/albedo-intent-client"
import { isXBullSelected } from "@/lib/xbull-adapter"
import { isHardwareWalletSelected, signTransaction } from "@/lib/stellar-wallet-kit"
import { buildClassicTrustlineTransactionXdr, parseSignedTxXdr } from "@/lib/classic-liq"
import { humanizePhaseError } from "@/lib/phase-error-presentation"
import { pickCopy } from "@/lib/phase-copy"
import { comparableStellarAccountG } from "@/lib/stellar-address"
import { formatLiq, isPhaseUnauthorizedError, NETWORK_PASSPHRASE } from "@/lib/phase-protocol"
import { playTacticalUiClick } from "@/lib/tactical-ui-click"
import { albedoRetiredSignMessage, isAlbedoRetired } from "@/lib/albedo-sunset"
import type { Props, RewardType, RewardFlowPhase, FaucetStatusResponse, ClassicLiqApiWallet } from "@/components/faucet/types"

export function useFaucetRewards(options: Props & { lang: string }) {
  const { lang, address, onNarrativeLog, onRefreshBalance, freighterNftCollect } = options
  const ch = pickCopy(lang).chamber
  const logs = ch.logs
  const normalizeToastError = useCallback(
    (msg: string) => {
      const h = humanizePhaseError(msg, ch.phaseHostContractErrors, ch.phaseHostContractUnknown, lang)
      if (h) return h
      return isPhaseUnauthorizedError(msg) ? ch.biometricTrustGateClosed : msg
    },
    [ch.biometricTrustGateClosed, ch.phaseHostContractErrors, ch.phaseHostContractUnknown, lang],
  )

  const [status, setStatus] = useState<FaucetStatusResponse | null>(null)
  /** phase-220: last public tx hash shown through the explorer panel. */
  const [lastTxHash, setLastTxHash] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingReward, setLoadingReward] = useState<RewardType | null>(null)
  const [rewardFlowPhase, setRewardFlowPhase] = useState<RewardFlowPhase>("idle")
  const [helpOpen, setHelpOpen] = useState(false)
  /** En compact (Forge lateral) las quests deben verse sin pulsar VER; el botón sigue permitiendo colapsar. */
  const [missionsOpen, setMissionsOpen] = useState(true)
  const [nftCollectBusy, setNftCollectBusy] = useState(false)
  /** null = sin comprobar; loading / resultado de owner on-chain para Collect. */
  const [nftCollectEligibility, setNftCollectEligibility] = useState<
    | null
    | { status: "loading" }
    | { status: "ready"; viewerIsOwner: boolean; onChainOwner: string }
    | { status: "error"; message: string }
  >(null)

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

  const request = useCallback(
    async (reward: RewardType) => {
      if (!address || loading || loadingReward) return
      playTacticalUiClick()
      setLoading(true)
      setLoadingReward(reward)
      setRewardFlowPhase("idle")
      onNarrativeLog?.(
        lang === "es"
          ? `[ SOLICITANDO_RECOMPENSA :: ${reward.toUpperCase()} ]`
          : `[ REQUESTING_REWARD :: ${reward.toUpperCase()} ]`,
      )
      try {
        const trustOk = await ensureClassicTrustlineForReward()
        if (!trustOk) {
          await loadStatus()
          return
        }

        setRewardFlowPhase("transmit")
        const res = await fetch("/api/faucet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ walletAddress: address, reward }),
        })
        const data = (await res.json().catch(() => ({}))) as {
          error?: string
          detail?: string
          ok?: boolean
          pending?: boolean
          note?: string
          hash?: string
          amountStroops?: string
        }
        if (!res.ok) {
          const msg = typeof data.error === "string" ? data.error : `HTTP ${res.status}`
          const detail = typeof data.detail === "string" ? data.detail : undefined
          onNarrativeLog?.(`${logs.faucetFailPrefix} ${msg}${detail ? ` — ${detail}` : ""}`)
          toast.error(normalizeToastError(msg), detail ? { description: detail } : undefined)
          await loadStatus()
          return
        }
        if (data.pending || data.ok === false) {
          const msg =
            typeof data.note === "string"
              ? data.note
              : lang === "es"
                ? "Transacción pendiente en ledger. Reintenta en unos segundos."
                : "Transaction pending on ledger. Retry in a few seconds."
          onNarrativeLog?.(`${logs.tracePrefix} ${msg}`)
          toast.message(msg)
          await loadStatus()
          return
        }
        const amount = formatLiq(data.amountStroops ?? "0")
        const line =
          lang === "es"
            ? `[ RECOMPENSA_ACREDITADA ] +${amount} PHASELQ`
            : `[ REWARD_CREDITED ] +${amount} PHASELQ`
        onNarrativeLog?.(logs.faucetOk)
        onNarrativeLog?.(line)
        if (data.hash) {
          setLastTxHash(data.hash)
          onNarrativeLog?.(`${logs.tracePrefix} ${data.hash}`)
        }
        toast.success(line, {
          icon: <TokenIcon className="h-4 w-4" pulse />,
        })
        await onRefreshBalance()
        await loadStatus()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        onNarrativeLog?.(`${logs.faucetFailPrefix} ${msg}`)
        toast.error(normalizeToastError(msg))
      } finally {
        setLoading(false)
        setLoadingReward(null)
        setRewardFlowPhase("idle")
      }
    },
    [
      address,
      ensureClassicTrustlineForReward,
      lang,
      loadStatus,
      loading,
      loadingReward,
      logs,
      normalizeToastError,
      onNarrativeLog,
      onRefreshBalance,
    ],
  )

  const handleFreighterNftCollect = useCallback(async () => {
    if (!address || !freighterNftCollect) return
    playTacticalUiClick()
    setNftCollectBusy(true)
    try {
      const res = await fetch("/api/phase-nft/custodian-release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tokenId: freighterNftCollect.tokenId,
          recipientWallet: address,
        }),
        cache: "no-store",
      })
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        hash?: string | null
        error?: string
        detail?: string
        code?: string
      }
      if (!res.ok) {
        const msg =
          data.code === "NOT_ISSUER_CUSTODY"
            ? lang === "es"
              ? "El NFT no está en custodia del emisor configurado (quizá ya está en tu wallet)."
              : "This NFT is not held by the configured issuer (it may already be in your wallet)."
            : data.detail || data.error || `HTTP ${res.status}`
        onNarrativeLog?.(
          lang === "es" ? `[ NFT_COLLECT_FAIL ] ${msg}` : `[ NFT_COLLECT_FAIL ] ${msg}`,
        )
        toast.error(normalizeToastError(msg))
        return
      }
      const hash = typeof data.hash === "string" ? data.hash : undefined
      toast.success(
        lang === "es"
          ? `NFT enviado a tu wallet${hash ? `. Hash: ${hash}` : ""}`
          : `NFT sent to your wallet${hash ? `. Hash: ${hash}` : ""}`,
      )
      if (hash) {
        setLastTxHash(hash)
        onNarrativeLog?.(`${logs.tracePrefix} ${hash}`)
      }
      setNftCollectEligibility({
        status: "ready",
        viewerIsOwner: true,
        onChainOwner: address,
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      toast.error(normalizeToastError(msg))
      onNarrativeLog?.(`${logs.faucetFailPrefix} ${msg}`)
    } finally {
      setNftCollectBusy(false)
    }
  }, [
    address,
    freighterNftCollect,
    lang,
    logs.faucetFailPrefix,
    logs.tracePrefix,
    normalizeToastError,
    onNarrativeLog,
  ])


  return { status, lastTxHash, loading, loadingReward, rewardFlowPhase, helpOpen, setHelpOpen, missionsOpen, setMissionsOpen, nftCollectBusy, nftCollectEligibility, request, handleFreighterNftCollect, loadStatus }
}
