"use client"

import { SearchTab } from "@/components/profile/search-tab"
import { OffersTab } from "@/components/profile/offers-tab"
import { AchievementsTab } from "@/components/profile/achievements-tab"
import type { getProfileCopy } from "@/components/profile/profile-copy"

export type ProfileTab = "artifacts" | "rewards" | "search" | "offers" | "achievements"
type Copy = ReturnType<typeof getProfileCopy>
type NftItem = { tokenId: number; name: string; image?: string; collectionId?: number }

export function ProfileTabs({ tab, onTabChange, address, nfts, nftsLoading, t, lang }: {
  tab: ProfileTab
  onTabChange: (tab: ProfileTab) => void
  address: string
  nfts: NftItem[]
  nftsLoading: boolean
  t: Copy
  lang: string
}) {
  const tabs: { id: ProfileTab; label: string }[] = [
    { id: "artifacts", label: t.artifacts },
    { id: "rewards", label: t.rewards },
    { id: "offers", label: t.offers },
    { id: "achievements", label: t.achievements },
    { id: "search", label: t.search },
  ]
  return (
    <>
      <div className="flex border-b border-violet-800/20 shrink-0">
        {tabs.map(({ id, label }) => <button key={id} type="button" onClick={() => onTabChange(id)} className={[
          "flex-1 py-2.5 font-mono text-[10px] uppercase tracking-widest transition-colors",
          tab === id ? "text-violet-300 border-b-2 border-violet-500 -mb-px" : "text-zinc-600 hover:text-zinc-400",
        ].join(" ")}>{label}</button>)}
      </div>
      <div className="flex-1 overflow-y-auto px-4 py-3 min-h-0">
        {tab === "artifacts" && (nftsLoading ? (
          <p className="font-mono text-[9px] text-zinc-600 pt-2">{t.loading}</p>
        ) : nfts.length === 0 ? (
          <p className="font-mono text-[9px] text-zinc-600 pt-2">{t.noArtifacts}</p>
        ) : (
          <div className="grid grid-cols-3 gap-2">
            {nfts.map((nft) => <div key={nft.tokenId} className="group flex flex-col gap-1">
              <div className="aspect-square overflow-hidden border border-zinc-800 bg-zinc-900 group-hover:border-violet-700/50 transition-colors">
                {nft.image ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={nft.image} alt={nft.name} className="h-full w-full object-cover" />
            ) : <div className="h-full w-full flex items-center justify-center"><span className="font-mono text-[8px] text-zinc-700">#{nft.tokenId}</span></div>}
              </div>
              <p className="font-mono text-[8px] text-zinc-600 truncate leading-tight">{nft.name}</p>
            </div>)}
          </div>
        ))}
        {tab === "rewards" && <div className="pt-2 space-y-1"><a href="/faucet" className="block font-mono text-[9px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors">→ FAUCET / REWARDS</a></div>}
        {tab === "offers" && <OffersTab address={address} t={t} />}
        {tab === "achievements" && <AchievementsTab address={address} t={t} lang={lang} />}
        {tab === "search" && <SearchTab t={t} viewerAddress={address} />}
      </div>
    </>
  )
}
