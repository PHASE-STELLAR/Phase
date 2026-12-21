"use client"

import { WalletAvatar } from "@/components/wallet-avatar"
import { WalletBadge } from "@/components/wallet-badge"
import { AvatarPicker } from "@/components/profile/avatar-picker"
import { fillCopy, pickCopy } from "@/lib/phase-copy"
import type { getProfileCopy } from "@/components/profile/profile-copy"

type Copy = ReturnType<typeof getProfileCopy>
type NftItem = { tokenId: number; name: string; image?: string; collectionId?: number }

export function ProfileHeader({ address, profile, t, lang, copied, onCopy, onQrOpen, nfts, nftsLoading, worldsCount, avatarSelectorOpen, onAvatarSelectorOpen, savingAvatar, chooseAvatarText, resetText, onSelectAvatar }: {
  address: string
  profile: { avatar_token_id?: number; display_name?: string | null; completeness?: { score: number } }
  t: Copy
  lang: string
  copied: boolean
  onCopy: () => void
  onQrOpen: () => void
  nfts: NftItem[]
  nftsLoading: boolean
  worldsCount: number | null
  avatarSelectorOpen: boolean
  onAvatarSelectorOpen: (open: boolean) => void
  savingAvatar: boolean
  chooseAvatarText: string
  resetText: string
  onSelectAvatar: (tokenId: number | null) => void
}) {
  return (
    <>
      <div className="px-5 pt-5 pb-4 border-b border-violet-800/20 flex items-start gap-3">
        <button type="button" onClick={() => onAvatarSelectorOpen(!avatarSelectorOpen)} disabled={nfts.length === 0} className="shrink-0 rounded-full border border-violet-700/40 hover:border-violet-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
          <WalletAvatar key={profile.avatar_token_id ?? "no-avatar"} wallet={address} displayName={profile.display_name ?? undefined} size={40} />
        </button>
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="flex items-center gap-2 mb-0.5">
            <p className="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-violet-400">{t.profile}</p>
            <WalletBadge />
          </div>
          {profile.display_name && <p className="font-mono text-[11px] text-zinc-200 font-medium truncate mb-0.5">{profile.display_name}</p>}
          <div className="flex items-center gap-2">
            <span className="font-mono text-[10px] tracking-widest text-zinc-500 truncate">{address.length < 14 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`}</span>
            <button type="button" onClick={onCopy} className="shrink-0 font-mono text-[8px] uppercase tracking-widest text-zinc-700 hover:text-violet-400 transition-colors">{copied ? t.copied : t.copyAddress}</button>
            <button type="button" onClick={onQrOpen} title="Show QR Code" className="shrink-0 font-mono text-[8px] uppercase tracking-widest text-zinc-700 hover:text-violet-400 transition-colors">[QR]</button>
          </div>
          {profile.completeness && <p className="font-mono text-[8px] text-violet-500 mt-1">{fillCopy(pickCopy(lang).profileCompleteness.progressHint, { score: profile.completeness.score })}</p>}
        </div>
      </div>
      <AvatarPicker open={avatarSelectorOpen} items={nfts} selectedTokenId={profile.avatar_token_id} saving={savingAvatar} chooseText={chooseAvatarText} resetText={resetText} onSelect={onSelectAvatar} onClose={() => onAvatarSelectorOpen(false)} />
      <div className="grid grid-cols-2 gap-px bg-violet-800/10 border-b border-violet-800/20">
        {[
          { label: t.statArtifacts, value: nftsLoading ? t.loading : nfts.length },
          { label: t.statPhaseLQ, value: "—" },
          { label: t.statWorlds, value: worldsCount ?? t.loading },
          { label: t.statNarratives, value: nfts.length > 0 ? nfts.length : "—" },
        ].map(({ label, value }) => (
          <div key={label} className="bg-zinc-900/80 px-4 py-3 flex flex-col gap-1">
            <span className="font-mono text-[8px] uppercase tracking-[0.2em] text-zinc-500">{label}</span>
            <span className="font-mono text-[20px] font-medium leading-none text-zinc-100">{value}</span>
          </div>
        ))}
      </div>
    </>
  )
}
