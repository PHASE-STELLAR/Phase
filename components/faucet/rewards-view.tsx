"use client"

import type { ReactNode, Dispatch, SetStateAction } from "react"
import { ExplorerEnrichmentPanel } from "@/components/explorer-enrichment-panel"
import { playTacticalUiClick } from "@/lib/tactical-ui-click"
import { cn } from "@/lib/utils"
import { stellarExpertTestnetContractUrl } from "@/lib/phase-protocol"
import type { Props, RewardType, RewardState, FaucetStatusResponse } from "@/components/faucet/types"
import { FaucetHelpModal } from "@/components/faucet/help-modal"
import { pickCopy } from "@/lib/phase-copy"

type ChamberCopy = ReturnType<typeof pickCopy>["chamber"]
type Eligibility = { status: "loading" } | { status: "ready"; viewerIsOwner: boolean; onChainOwner: string } | { status: "error"; message: string } | null

export function FaucetRewardsView({
  address, className, compact, hideInlineMissionToggle, ch, lang, status, setHelpOpen, lastTxHash,
  nftCollectEligibility, freighterNftCollect, showViewerOwnsNft, showFreighterBlock, issuerG,
  showCustodyHint, showLiquidityLane, showMissionChain, missionsOpen, setMissionsOpen,
  missionClaimedCount, missionReadyCount, nftCollectBusy, handleFreighterNftCollect,
  showHeader, helpModal, rewardButton,
}: {
  address: Props["address"]; className?: string; compact: boolean; hideInlineMissionToggle: boolean;
  ch: ChamberCopy; lang: string; status: FaucetStatusResponse | null; setHelpOpen: (open: boolean) => void;
  lastTxHash: string | null; nftCollectEligibility: Eligibility; freighterNftCollect: Props["freighterNftCollect"];
  showViewerOwnsNft: boolean; showFreighterBlock: boolean; issuerG: string; showCustodyHint: boolean;
  showLiquidityLane: boolean; showMissionChain: boolean; missionsOpen: boolean;
  setMissionsOpen: Dispatch<SetStateAction<boolean>>; missionClaimedCount: number; missionReadyCount: number;
  nftCollectBusy: boolean; handleFreighterNftCollect: () => void | Promise<void>; showHeader: boolean;
  helpModal: ReactNode; rewardButton: (reward: RewardType, title: string, description: string, state?: RewardState) => ReactNode;
}) {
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
