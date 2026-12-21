"use client"

import { useCallback, useMemo } from "react"
import { FaucetRewardsView } from "@/components/faucet/rewards-view"
import { useFaucetRewards } from "@/hooks/use-faucet-rewards"
import type { Props, RewardType, RewardState } from "@/components/faucet/types"

import { useLang } from "@/components/lang-context"
import { FaucetHelpModal } from "@/components/faucet/help-modal"
import { TokenIcon } from "@/components/token-icon"
import {
  buildClassicTrustlineTransactionXdr,
  parseSignedTxXdr,
} from "@/lib/classic-liq"
import { formatLiq, getPublicClassicLiqIssuerG, stellarExpertTestnetContractUrl } from "@/lib/phase-protocol"
import { cn } from "@/lib/utils"
import { comparableStellarAccountG } from "@/lib/stellar-address"
import { pickCopy } from "@/lib/phase-copy"
import { ExplorerEnrichmentPanel } from "@/components/explorer-enrichment-panel"


export function LiquidityFaucetControl({
  address,
  tokenBalance: _tokenBalance,
  className,
  compact = false,
  onNarrativeLog,
  onRefreshBalance,
  freighterNftCollect = null,
  hideInlineMissionToggle = false,
  omitLiquidityLane = false,
  omitMissionChain = false,
  omitHeader = false,
  omitFreighterNftBlock = false,
}: Props) {
  const { lang } = useLang()
  const ch = useMemo(() => pickCopy(lang).chamber, [lang])
  const {
    status, lastTxHash, loading, loadingReward, rewardFlowPhase,
    helpOpen, setHelpOpen, missionsOpen, setMissionsOpen, nftCollectBusy,
    nftCollectEligibility, request, handleFreighterNftCollect, loadStatus,
  } = useFaucetRewards({ address, tokenBalance: _tokenBalance, className, compact, onNarrativeLog, onRefreshBalance, freighterNftCollect, hideInlineMissionToggle, omitLiquidityLane, omitMissionChain, omitHeader, omitFreighterNftBlock, lang })

  const closeHelp = useCallback(() => setHelpOpen(false), [setHelpOpen])

  const statusLabel = useCallback(
    (reward: RewardState | undefined) => {
      if (!reward) return lang === "es" ? "CARGANDO..." : "LOADING..."
      if (reward.requirementMet === false) return lang === "es" ? "BLOQUEADO" : "LOCKED"
      if (reward.claimable) return lang === "es" ? "LISTO" : "READY"
      if (reward.nextAt) {
        const t = new Date(reward.nextAt).toLocaleString(lang === "es" ? "es-ES" : "en-US")
        return `RESET @ ${t}`
      }
      return lang === "es" ? "RECLAMADO" : "CLAIMED"
    },
    [lang],
  )

  const rewardButton = (
    reward: RewardType,
    title: string,
    description: string,
    state: RewardState | undefined,
  ) => {
    const disabled = loading || loadingReward !== null || !state?.claimable
    const isActive = loadingReward === reward
    const trustlineUi = isActive && rewardFlowPhase === "trustline"
    const transmitUi = isActive && rewardFlowPhase === "transmit"
    const pct = Math.max(0, Math.min(100, state?.claimedAt ? 100 : state?.progressPct ?? 0))
    return (
      <div
        className={cn(
          "tactical-interactive-glitch rounded border border-cyan-400/30 bg-cyan-950/10 shadow-[inset_0_1px_0_rgba(34,211,238,0.06)]",
          compact ? "p-2" : "p-2.5",
        )}
      >
        <div className={cn("flex items-start justify-between gap-2", compact ? "mb-1" : "mb-1.5")}>
          <span
            className={cn(
              "font-semibold uppercase leading-tight tracking-[0.18em] text-cyan-100/95",
              compact ? "text-[10px] sm:text-[11px]" : "text-[11px] sm:text-xs",
            )}
          >
            {title}
          </span>
          <span
            className={cn(
              "shrink-0 font-mono font-semibold tabular-nums tracking-tight text-cyan-200/95",
              compact ? "text-xs" : "text-sm",
            )}
          >
            {state ? `+${formatLiq(state.amountStroops)}` : "—"}
            {state ? (
              <span className={cn("ml-1 font-medium text-cyan-400/80", compact ? "text-[10px]" : "text-[11px]")}>
                {ch.rewardsTokenTicker}
              </span>
            ) : null}
          </span>
        </div>
        <p className={cn("leading-snug text-cyan-100/60", compact ? "mb-1.5 text-[10px]" : "mb-2 text-[11px]")}>{description}</p>
        <div className={compact ? "mb-1.5" : "mb-2"}>
          <div className="h-2 w-full overflow-hidden rounded bg-cyan-950/70">
            <div
              className="h-full bg-cyan-300/75 transition-all"
              style={{ width: `${pct}%` }}
            />
          </div>
          <p className="mt-1.5 text-[10px] uppercase tracking-[0.16em] text-cyan-300/70">
            {lang === "es" ? "PROGRESO" : "PROGRESS"}{" "}
            <span className="tabular-nums">{pct}</span>%
          </p>
          {state?.requirementText && !state.claimedAt ? (
            <p className="mt-1 text-[10px] leading-snug text-gray-400">{state.requirementText}</p>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] uppercase tracking-[0.18em] text-cyan-300/75">{statusLabel(state)}</span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => void request(reward).catch(() => {})}
            className={cn(
              "tactical-phosphor text-[10px] font-semibold uppercase tracking-[0.18em] transition-colors",
              trustlineUi && "tactical-reward-trustline-establishing border-violet-600/70 text-violet-100",
              Boolean(state?.claimedAt) &&
                "cursor-not-allowed border border-gray-800 px-3 py-1 text-gray-600 opacity-50",
              !state?.claimedAt &&
                state?.claimable &&
                loadingReward === null &&
                !loading &&
                "cursor-pointer border border-cyan-800 bg-transparent px-3 py-1 text-cyan-100 hover:border-cyan-500 hover:bg-cyan-900/30",
              !state?.claimedAt &&
                (!state?.claimable || loading || loadingReward !== null) &&
                "cursor-not-allowed border border-cyan-950/50 bg-transparent px-3 py-1 text-cyan-600/50 opacity-60",
            )}
          >
            {loadingReward === reward
              ? trustlineUi
                ? ch.rewardsButtonEstablishingTrustline
                : transmitUi
                  ? ch.rewardsButtonTransmittingFunds
                  : lang === "es"
                    ? "PROCESANDO..."
                    : "PROCESSING..."
              : state?.claimedAt
                ? lang === "es"
                  ? "RECLAMADO"
                  : "CLAIMED"
                : lang === "es"
                  ? "RECLAMAR"
                  : "CLAIM"}
          </button>
        </div>
      </div>
    )
  }

  if (!address || status?.enabled === false) return null

  const missionRewards = [
    status?.rewards?.quest_connect_wallet,
    status?.rewards?.quest_first_collection,
    status?.rewards?.quest_first_settle,
  ]
  const missionReadyCount = missionRewards.filter((r) => r?.claimable).length
  const missionClaimedCount = missionRewards.filter((r) => Boolean(r?.claimedAt)).length

  const helpModal = <FaucetHelpModal open={helpOpen} copy={ch} onClose={() => setHelpOpen(false)} />

  const showHeader = !omitHeader
  const showLiquidityLane = !omitLiquidityLane
  const showMissionChain = !omitMissionChain
  const issuerG = getPublicClassicLiqIssuerG()
  const showViewerOwnsNft =
    !omitFreighterNftBlock &&
    Boolean(freighterNftCollect && address) &&
    nftCollectEligibility?.status === "ready" &&
    nftCollectEligibility.viewerIsOwner

  const showFreighterBlock =
    !omitFreighterNftBlock &&
    Boolean(freighterNftCollect && address) &&
    nftCollectEligibility?.status === "ready" &&
    !nftCollectEligibility.viewerIsOwner &&
    comparableStellarAccountG(nftCollectEligibility.onChainOwner) === comparableStellarAccountG(issuerG)

  const showCustodyHint =
    !omitFreighterNftBlock &&
    Boolean(freighterNftCollect && address) &&
    nftCollectEligibility?.status === "ready" &&
    !nftCollectEligibility.viewerIsOwner &&
    !showFreighterBlock &&
    comparableStellarAccountG(nftCollectEligibility.onChainOwner) !== comparableStellarAccountG(issuerG)

  return <FaucetRewardsView
    address={address} className={className} compact={compact} hideInlineMissionToggle={hideInlineMissionToggle}
    ch={ch} lang={lang} status={status} setHelpOpen={setHelpOpen} lastTxHash={lastTxHash}
    nftCollectEligibility={nftCollectEligibility} freighterNftCollect={freighterNftCollect}
    showViewerOwnsNft={showViewerOwnsNft} showFreighterBlock={showFreighterBlock} issuerG={issuerG}
    showCustodyHint={showCustodyHint} showLiquidityLane={showLiquidityLane} showMissionChain={showMissionChain}
    missionsOpen={missionsOpen} setMissionsOpen={setMissionsOpen} missionClaimedCount={missionClaimedCount}
    missionReadyCount={missionReadyCount} nftCollectBusy={nftCollectBusy} handleFreighterNftCollect={handleFreighterNftCollect}
    showHeader={showHeader} helpModal={<FaucetHelpModal open={helpOpen} copy={ch} onClose={closeHelp} />}
    rewardButton={rewardButton}
  />
}
