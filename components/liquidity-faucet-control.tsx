"use client"

import { albedoImplicitTxAllowed, isAlbedoSelectedInKit } from "@/lib/albedo-intent-client"
import { isXBullSelected } from "@/lib/xbull-adapter"
import { useCallback, useEffect, useState } from "react"
import { FaucetHelpModal } from "@/components/faucet/help-modal"
import { useFaucetRewards } from "@/hooks/use-faucet-rewards"
import type { Props, RewardType, RewardFlowPhase, FaucetStatusResponse, ClassicLiqApiWallet } from "@/components/faucet/types"
import { isHardwareWalletSelected, signTransaction } from "@/lib/stellar-wallet-kit"

import { toast } from "sonner"
import { useLang } from "@/components/lang-context"
import { TokenIcon } from "@/components/token-icon"
import {
  buildClassicTrustlineTransactionXdr,
  parseSignedTxXdr,
} from "@/lib/classic-liq"
import { humanizePhaseError } from "@/lib/phase-error-presentation"
import { pickCopy } from "@/lib/phase-copy"
import { comparableStellarAccountG } from "@/lib/stellar-address"
import {
  formatLiq,
  getPublicClassicLiqIssuerG,
  isPhaseUnauthorizedError,
  NETWORK_PASSPHRASE,
  stellarExpertTestnetContractUrl,
} from "@/lib/phase-protocol"
import { playTacticalUiClick } from "@/lib/tactical-ui-click"
import { cn } from "@/lib/utils"
import { albedoRetiredSignMessage, isAlbedoRetired } from "@/lib/albedo-sunset"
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
  const {
    status, lastTxHash, loading, loadingReward, rewardFlowPhase,
    helpOpen, setHelpOpen, missionsOpen, setMissionsOpen, nftCollectBusy,
    nftCollectEligibility, request, handleFreighterNftCollect, loadStatus,
  } = useFaucetRewards({ address, tokenBalance: _tokenBalance, className, compact, onNarrativeLog, onRefreshBalance, freighterNftCollect, hideInlineMissionToggle, omitLiquidityLane, omitMissionChain, omitHeader, omitFreighterNftBlock, lang })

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

  return (
    <section
      className={cn(
        "tactical-quest-flow w-full rounded border border-cyan-400/35 bg-slate-950/40 shadow-[inset_0_0_0_1px_rgba(34,211,238,0.05)] backdrop-blur-[2px]",
        compact ? "tactical-quest-flow--compact p-2 sm:p-2.5" : "p-3 sm:p-3.5",
        className,
      )}
    >
      {helpModal}
      {showHeader ? (
        <header className={compact ? "mb-1.5" : "mb-2.5"}>
          <div className="flex items-center justify-between gap-2">
            {hideInlineMissionToggle ? (
              <p className="tactical-phosphor min-w-0 flex-1 text-[10px] uppercase tracking-[0.18em] text-cyan-300/85 sm:text-[11px]">
                {ch.rewardsQuestProgress}{" "}
                <span className="tabular-nums text-cyan-100/95">
                  {status?.questOverview
                    ? `${status.questOverview.completed}/${status.questOverview.total}`
                    : "—/—"}
                </span>
              </p>
            ) : (
              <p className="tactical-phosphor min-w-0 flex-1 text-[11px] uppercase tracking-[0.22em] text-cyan-100 sm:text-xs">
                {ch.rewardsSectionTitle}
              </p>
            )}
            <button
              type="button"
              onClick={() => {
                playTacticalUiClick()
                setHelpOpen(true)
              }}
              aria-label={ch.rewardsHelpAria}
              title={ch.rewardsHelpAria}
              className="tactical-interactive-glitch tactical-phosphor flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-cyan-400/50 bg-cyan-950/40 text-sm font-bold text-cyan-200 transition hover:border-cyan-300 hover:bg-cyan-900/50 hover:text-white"
            >
              ?
            </button>
          </div>
          <div className={hideInlineMissionToggle ? "mt-1.5" : compact ? "mt-1" : "mt-2"}>
            <div className={cn("w-full overflow-hidden rounded bg-cyan-950/70", compact ? "h-1.5" : "h-2")}>
              <div
                className="h-full bg-cyan-300/80 transition-all"
                style={{ width: `${status?.questOverview?.progressPct ?? 0}%` }}
              />
            </div>
            {!hideInlineMissionToggle ? (
              <p className={cn("text-[10px] uppercase tracking-[0.16em] text-cyan-300/75", compact ? "mt-1" : "mt-1.5")}>
                {ch.rewardsQuestProgress}{" "}
                <span className="tabular-nums">
                  {status?.questOverview
                    ? `${status.questOverview.completed}/${status.questOverview.total}`
                    : "—/—"}
                </span>
              </p>
            ) : null}
          </div>
        </header>
      ) : (
        <div className={cn("mb-1.5 flex justify-end", compact && "mb-1")}>
          <button
            type="button"
            onClick={() => {
              playTacticalUiClick()
              setHelpOpen(true)
            }}
            aria-label={ch.rewardsHelpAria}
            title={ch.rewardsHelpAria}
            className="tactical-interactive-glitch tactical-phosphor flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-cyan-400/50 bg-cyan-950/40 text-xs font-bold text-cyan-200 transition hover:border-cyan-300 hover:bg-cyan-900/50 hover:text-white sm:h-8 sm:w-8 sm:text-sm"
          >
            ?
          </button>
        </div>
      )}
      {lastTxHash ? <ExplorerEnrichmentPanel hash={lastTxHash} compact={compact} /> : null}
      {freighterNftCollect && address && nftCollectEligibility?.status === "loading" ? (
        <div
          className={cn(
            "mb-2 rounded border border-cyan-500/35 bg-cyan-950/25 px-2 py-2",
            compact && "mb-1.5 py-1.5",
          )}
        >
          <p className="text-[9px] font-semibold uppercase tracking-widest text-cyan-200/90">
            {ch.rewardsNftCollectVerifying}
          </p>
        </div>
      ) : freighterNftCollect && address && nftCollectEligibility?.status === "error" ? (
        <div
          className={cn(
            "mb-2 rounded border border-red-500/40 bg-red-950/20 px-2 py-2",
            compact && "mb-1.5 py-1.5",
          )}
        >
          <p className="text-[9px] font-semibold uppercase tracking-widest text-red-200/95">
            {ch.rewardsNftCollectVerifyFailed}
          </p>
          <p className="mt-1 text-[8px] leading-snug text-red-100/80">{nftCollectEligibility.message}</p>
        </div>
      ) : null}
      {showViewerOwnsNft && freighterNftCollect ? (
        <div
          className={cn(
            "mb-2 rounded border border-emerald-500/40 bg-emerald-950/20 px-2 py-2",
            compact && "mb-1.5 py-1.5",
          )}
        >
          <p className="text-[9px] font-semibold uppercase tracking-widest text-emerald-200/95">
            {ch.rewardsNftInWalletTitle}
          </p>
          <p className="mt-1 text-[9px] leading-snug text-emerald-100/80">
            {lang === "es"
              ? `Token #${freighterNftCollect.tokenId} · contrato PHASE en testnet.`
              : `Token #${freighterNftCollect.tokenId} · PHASE contract on testnet.`}
          </p>
          <a
            href={stellarExpertTestnetContractUrl()}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => playTacticalUiClick()}
            className="tactical-interactive-glitch mt-2 inline-flex border border-emerald-400/50 px-2 py-1.5 text-[10px] font-bold uppercase tracking-widest text-emerald-100 hover:border-emerald-300 hover:text-white"
          >
            {ch.rewardsNftStellarExpertLink}
            <span className="ml-1 text-[0.65em] font-normal opacity-80" aria-hidden>
              ↗
            </span>
          </a>
        </div>
      ) : showFreighterBlock && freighterNftCollect ? (
        <div
          className={cn(
            "mb-2 rounded border border-violet-400/35 bg-violet-950/20 px-2 py-2",
            compact && "mb-1.5 py-1.5",
          )}
        >
          <p className="text-[9px] font-semibold uppercase tracking-widest text-violet-200/90">
            {ch.rewardsNftCollectPanelTitle}
          </p>
          <p className="mt-1 text-[9px] leading-snug text-violet-100/75">
            {ch.rewardsNftCollectPanelBody
              .replace("{tokenId}", String(freighterNftCollect.tokenId))
              .replace("{issuerShort}", issuerG.slice(0, 6))}
          </p>
          <button
            type="button"
            disabled={nftCollectBusy}
            onClick={() => void handleFreighterNftCollect()}
            className="tactical-interactive-glitch mt-2 w-full border border-violet-400/55 py-2 text-[10px] font-bold uppercase tracking-widest text-violet-100 hover:border-violet-300 disabled:opacity-50"
          >
            {nftCollectBusy ? ch.rewardsNftCollectSending : ch.rewardsNftCollectButton}
          </button>
        </div>
      ) : showCustodyHint && freighterNftCollect ? (
        <div
          className={cn(
            "mb-2 rounded border border-violet-500/35 bg-violet-950/20 px-2 py-2",
            compact && "mb-1.5 py-1.5",
          )}
        >
          <p className="text-[9px] font-semibold uppercase tracking-widest text-violet-200/90">
            {lang === "es" ? "NFT · NO EN CUSTODIA DEL EMISOR" : "NFT · NOT IN ISSUER CUSTODY"}
          </p>
          <p className="mt-1 text-[9px] leading-snug text-violet-100/80">
            {ch.rewardsNftNotIssuerCustodyBody.replace("{tokenId}", String(freighterNftCollect.tokenId))}
          </p>
        </div>
      ) : null}
      {showLiquidityLane ? (
        <div className="tactical-quest-flow__lane">
          <p className="tactical-quest-flow__lane-title">{ch.rewardsLiquidityLaneTitle}</p>
          <div className={cn("flex w-full flex-col", compact ? "gap-2" : "gap-3")}>
            {rewardButton(
              "genesis",
              "GENESIS SUPPLY",
              lang === "es" ? "Carga inicial para wallets nuevas." : "Initial bootstrap supply for new wallets.",
              status?.rewards?.genesis,
            )}
            {rewardButton(
              "daily",
              "DAILY RECHARGE",
              lang === "es" ? "Recarga diaria para pruebas en testnet." : "Daily recharge for testnet experimentation.",
              status?.rewards?.daily,
            )}
          </div>
        </div>
      ) : null}
      {showMissionChain ? (
      <div className="tactical-quest-flow__missions">
        <div className="tactical-quest-flow__rail" aria-hidden />
        <div className="flex items-center justify-between gap-2 pl-5">
          <p className="tactical-quest-flow__chain-title">{ch.rewardsMissionChainTitle}</p>
          {compact && !hideInlineMissionToggle ? (
            <button
              type="button"
              onClick={() => {
                playTacticalUiClick()
                setMissionsOpen((o) => !o)
              }}
              className="tactical-interactive-glitch rounded border border-cyan-500/45 bg-cyan-950/25 px-2 py-0.5 text-[9px] uppercase tracking-[0.2em] text-cyan-200 hover:border-cyan-300 hover:text-white"
              aria-expanded={missionsOpen}
            >
              {missionsOpen ? (lang === "es" ? "OCULTAR" : "HIDE") : lang === "es" ? "VER" : "VIEW"}
            </button>
          ) : null}
        </div>
        {compact && !hideInlineMissionToggle && !missionsOpen ? (
          <div className="mt-1 ml-5 rounded border border-cyan-900/45 bg-black/35 px-2 py-1 text-[9px] uppercase tracking-[0.18em] text-cyan-300/85">
            {lang === "es" ? "RESUMEN" : "SUMMARY"} · {missionClaimedCount}/3 ·{" "}
            {lang === "es" ? "LISTAS" : "READY"} {missionReadyCount}
          </div>
        ) : (
          <div className="pl-1">
            <div className="tactical-quest-step">
              {rewardButton(
                "quest_connect_wallet",
                "QUEST_01 · CONNECT",
                lang === "es" ? "Primera conexión de wallet." : "First wallet connection reward.",
                status?.rewards?.quest_connect_wallet,
              )}
            </div>
            <div className="tactical-quest-step">
              {rewardButton(
                "quest_first_collection",
                "QUEST_02 · COLLECTION",
                lang === "es" ? "Crear tu primera colección." : "Create your first collection.",
                status?.rewards?.quest_first_collection,
              )}
            </div>
            <div className="tactical-quest-step">
              {rewardButton(
                "quest_first_settle",
                "QUEST_03 · SETTLEMENT",
                lang === "es" ? "Completar tu primer settlement." : "Complete your first settlement.",
                status?.rewards?.quest_first_settle,
              )}
            </div>
          </div>
        )}
      </div>
      ) : null}
    </section>
  )
}
