"use client"

import { useState, useEffect, useCallback, useRef } from "react"
import { useRouter } from "next/navigation"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { useLang } from "@/components/lang-context"
import { WalletAvatar } from "./wallet-avatar"
import { WalletBadge } from "./wallet-badge"
import { QrCodeDialog } from "./qr-code-dialog"
import { fillCopy, pickCopy } from "@/lib/phase-copy"
import { SearchTab, type SearchCopy } from "@/components/profile/search-tab"
import { OffersTab, type OffersTabCopy } from "@/components/profile/offers-tab"
import { AchievementsTab, type AchievementsTabCopy } from "@/components/profile/achievements-tab"

type NftItem = {
  tokenId: number
  name: string
  image?: string
  collectionId?: number
}

type Tab = "artifacts" | "rewards" | "search" | "offers" | "achievements"

function truncateAddress(addr: string) {
  if (!addr || addr.length < 14) return addr
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`
}

function avatarInitials(displayName: string | undefined, address: string): string {
  if (displayName?.trim()) {
    const words = displayName.trim().split(/\s+/)
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase()
    return displayName.slice(0, 2).toUpperCase()
  }
  return address.slice(1, 3).toUpperCase()
}

type ProfilePanelProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  address: string
  disconnect: () => void
}

export function ProfilePanel({ open, onOpenChange, address, disconnect }: ProfilePanelProps) {
  const { lang } = useLang()
  const router = useRouter()

  const [tab, setTab] = useState<Tab>("artifacts")
  const [profile, setProfile] = useState<ProfileData>({})
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState<ProfileData>({})
  const [saving, setSaving] = useState(false)
  const [saveMsg, setSaveMsg] = useState("")
  const [nfts, setNfts] = useState<NftItem[]>([])
  const [nftsLoading, setNftsLoading] = useState(false)
  const [worldsCount, setWorldsCount] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const [avatarSelectorOpen, setAvatarSelectorOpen] = useState(false)
  const [savingAvatar, setSavingAvatar] = useState(false)
  const [qrDialogOpen, setQrDialogOpen] = useState(false)
  const selectorRef = useRef<HTMLDivElement>(null)

  const t =
    lang === "es"
      ? {
          profile: "◈ PERFIL",
          artifacts: "ARTEFACTOS",
          rewards: "RECOMPENSAS",
          statArtifacts: "ARTEFACTOS",
          statWorlds: "MUNDOS",
          statPhaseLQ: "PHASELQ",
          statNarratives: "NARRATIVAS",
          socialLabel: "// SOCIAL_LINKS",
          displayName: "Nombre",
          twitter: "Twitter / X",
          discord: "Discord",
          telegram: "Telegram",
          edit: "[ EDITAR ]",
          save: "[ GUARDAR ]",
          cancel: "[ CANCELAR ]",
          saving: "[ GUARDANDO... ]",
          saved: "[ GUARDADO ]",
          copyAddress: "[ COPIAR ]",
          copied: "[ COPIADO ]",
          disconnect: "[ DESCONECTAR_WALLET ]",
          noArtifacts: "Sin artefactos en esta wallet.",
          loading: "···",
          quickRewards: "◈ RECOMPENSAS",
          quickSignals: "◉ SEÑALES",
          search: "BUSCAR",
          searchPlaceholder: "Nombre, @twitter, discord, wallet...",
          searchInitial: "[ INGRESAR_TÉRMINO ]",
          searchNoResults: "[ SIN_RESULTADOS ]",
          searchSearching: "[ BUSCANDO… ]",
          viewProfile: "[ VER ]",
          filterAll: "TODO",
          filterCollectors: "COLECCIONISTAS",
          filterWorldCreators: "CREADORES",
          filterFollowing: "SIGUIENDO",
          suggested: "// COLECCIONISTAS_SUGERIDOS",
          totalCollectors: "coleccionistas en PHASE",
          viewAll: "[ VER_TODOS ]",
          offers: "OFERTAS",
          offersReceived: "// OFERTAS_RECIBIDAS",
          offersSent: "// OFERTAS_ENVIADAS",
          noOffers: "[ SIN_OFERTAS ]",
          accept: "[ ACEPTAR ]",
          reject: "[ RECHAZAR ]",
          offerPending: "PENDIENTE",
          offerAccepted: "ACEPTADA",
          offerRejected: "RECHAZADA",
          offerExpired: "EXPIRADA",
          listNft: "[ LISTAR_NFT ]",
          listed: "[ LISTADO ]",
          cancelListing: "[ CANCELAR ]",
          listPrice: "Precio PHASELQ",
          listAcceptsOffers: "Acepta ofertas",
          listMinOffer: "Oferta mínima",
          listSubmit: "[ PUBLICAR ]",
          achievements: "LOGROS",
          achievementsTitle: "// LOGROS",
          achievementsUnlocked: "// DESBLOQUEADOS",
          achievementsLocked: "// BLOQUEADOS",
          achievementsEmpty: "[ SIN_LOGROS ]",
          achievementsProgress: "Progreso",
          achievementsTimeline: "// CRONOLOGÍA",
          placeholder: {
            displayName: "alias o nombre",
            twitter: "@handle",
            discord: "usuario#0000",
            telegram: "@handle",
          },
        }
      : {
          profile: "◈ PROFILE",
          artifacts: "ARTIFACTS",
          rewards: "REWARDS",
          statArtifacts: "ARTIFACTS",
          statWorlds: "WORLDS",
          statPhaseLQ: "PHASELQ",
          statNarratives: "NARRATIVES",
          socialLabel: "// SOCIAL_LINKS",
          displayName: "Display name",
          twitter: "Twitter / X",
          discord: "Discord",
          telegram: "Telegram",
          edit: "[ EDIT ]",
          save: "[ SAVE ]",
          cancel: "[ CANCEL ]",
          saving: "[ SAVING... ]",
          saved: "[ SAVED ]",
          copyAddress: "[ COPY ]",
          copied: "[ COPIED ]",
          disconnect: "[ DISCONNECT_WALLET ]",
          noArtifacts: "No artifacts in this wallet.",
          loading: "···",
          quickRewards: "◈ REWARDS",
          quickSignals: "◉ SIGNALS",
          search: "SEARCH",
          searchPlaceholder: "Name, @twitter, discord, wallet...",
          searchInitial: "[ ENTER_SEARCH_TERM ]",
          searchNoResults: "[ NO_RESULTS ]",
          searchSearching: "[ SEARCHING… ]",
          viewProfile: "[ VIEW ]",
          filterAll: "ALL",
          filterCollectors: "COLLECTORS",
          filterWorldCreators: "WORLD CREATORS",
          filterFollowing: "FOLLOWING",
          suggested: "// SUGGESTED_COLLECTORS",
          totalCollectors: "collectors in PHASE",
          viewAll: "[ VIEW_ALL ]",
          offers: "OFFERS",
          offersReceived: "// OFFERS_RECEIVED",
          offersSent: "// OFFERS_SENT",
          noOffers: "[ NO_OFFERS ]",
          accept: "[ ACCEPT ]",
          reject: "[ REJECT ]",
          offerPending: "PENDING",
          offerAccepted: "ACCEPTED",
          offerRejected: "REJECTED",
          offerExpired: "EXPIRED",
          listNft: "[ LIST_NFT ]",
          listed: "[ LISTED ]",
          cancelListing: "[ CANCEL ]",
          listPrice: "Price PHASELQ",
          listAcceptsOffers: "Accept offers",
          listMinOffer: "Min offer",
          listSubmit: "[ PUBLISH ]",
          achievements: "ACHIEVEMENTS",
          achievementsTitle: "// ACHIEVEMENTS",
          achievementsUnlocked: "// UNLOCKED",
          achievementsLocked: "// LOCKED",
          achievementsEmpty: "[ NO_ACHIEVEMENTS ]",
          achievementsProgress: "Progress",
          achievementsTimeline: "// TIMELINE",
          placeholder: {
            displayName: "alias or name",
            twitter: "@handle",
            discord: "user#0000",
            telegram: "@handle",
          },
        }

  const loadProfile = useCallback(async () => {
    if (!address) return
    try {
      const res = await fetch(`/api/profile?wallet=${encodeURIComponent(address)}`)
      if (!res.ok) return
      const json = (await res.json()) as {
        profile: ProfileData | null
        completeness?: ProfileData["completeness"]
      }
      if (json.profile) {
        setProfile(json.profile)
        setForm(json.profile)
      } else if (json.completeness) {
        setProfile({ completeness: json.completeness })
      }
    } catch { /* ignore */ }
  }, [address])

  const loadNfts = useCallback(async () => {
    if (!address) return
    setNftsLoading(true)
    try {
      const res = await fetch(`/api/wallet/phase-nfts?address=${encodeURIComponent(address)}`)
      if (!res.ok) return
      const json = (await res.json()) as { items?: NftItem[] }
      setNfts(json.items ?? [])
    } catch { /* ignore */ }
    finally { setNftsLoading(false) }
  }, [address])

  const loadWorlds = useCallback(async () => {
    try {
      const res = await fetch("/api/world")
      if (!res.ok) return
      const json = (await res.json()) as { items?: unknown[] }
      setWorldsCount(json.items?.length ?? 0)
    } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    if (!open || !address) return
    void loadProfile()
    void loadNfts()
    void loadWorlds()
  }, [open, address, loadProfile, loadNfts, loadWorlds])

  // Close avatar selector on click outside
  useEffect(() => {
    if (!avatarSelectorOpen) return
    function handleClickOutside(e: MouseEvent) {
      if (selectorRef.current && !selectorRef.current.contains(e.target as Node)) {
        setAvatarSelectorOpen(false)
      }
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [avatarSelectorOpen])

  async function handleSave() {
    setSaving(true)
    setSaveMsg("")
    try {
      const res = await fetch("/api/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet: address, ...form, expected_version: profile.version ?? 0 }),
      })
      if (!res.ok) throw new Error("save failed")
      const saved = (await res.json()) as { profile: ProfileData }
      setProfile(saved.profile)
      setForm(saved.profile)
      setEditing(false)
      setSaveMsg(t.saved)
      setTimeout(() => setSaveMsg(""), 2500)
    } catch {
      setSaveMsg("Error")
    } finally {
      setSaving(false)
    }
  }

  function handleDisconnect() {
    onOpenChange(false)
    setTimeout(disconnect, 150)
  }

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch { /* ignore */ }
  }

  const TABS: { id: Tab; label: string }[] = [
    { id: "artifacts", label: t.artifacts },
    { id: "rewards", label: t.rewards },
    { id: "offers", label: t.offers },
    { id: "achievements", label: t.achievements },
    { id: "search", label: t.search },
  ]

  const SOCIAL_FIELDS = [
    { key: "display_name" as const, label: t.displayName, ph: t.placeholder.displayName },
    { key: "twitter" as const, label: t.twitter, ph: t.placeholder.twitter },
    { key: "discord" as const, label: t.discord, ph: t.placeholder.discord },
    { key: "telegram" as const, label: t.telegram, ph: t.placeholder.telegram },
  ]

  async function handleSelectAvatar(tokenId: number | null) {
    setSavingAvatar(true)
    const selectedNft = tokenId !== null ? nfts.find((n) => n.tokenId === tokenId) : undefined
    const avatar_image_url = selectedNft?.image?.trim() || undefined
    try {
      const res = await fetch("/api/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          wallet: address,
          display_name: profile.display_name,
          twitter: profile.twitter,
          discord: profile.discord,
          telegram: profile.telegram,
          avatar_token_id: tokenId,
          avatar_image_url,
          expected_version: profile.version ?? 0,
        }),
      })
      if (!res.ok) throw new Error("save failed")
      const saved = (await res.json()) as { profile: ProfileData }
      setProfile(saved.profile)
      setAvatarSelectorOpen(false)
    } catch { /* ignore */ }
    finally { setSavingAvatar(false) }
  }

  const chooseAvatarText = lang === "es" ? "◈ ELEGIR_AVATAR" : "◈ CHOOSE_AVATAR"
  const resetText = lang === "es" ? "[ RESETEAR ]" : "[ RESET ]"

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-[min(100vw,22rem)] flex flex-col gap-0 p-0 border-l border-violet-800/30 bg-[#0a0a0f] text-zinc-100 overflow-hidden"
      >
        <SheetTitle className="sr-only">{t.profile}</SheetTitle>

        {/* ── Header ── */}
        <div className="px-5 pt-5 pb-4 border-b border-violet-800/20 flex items-start gap-3">
          {/* Avatar - clickable */}
          <button
            type="button"
            onClick={() => setAvatarSelectorOpen(!avatarSelectorOpen)}
            disabled={nfts.length === 0}
            className="shrink-0 rounded-full border border-violet-700/40 hover:border-violet-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <WalletAvatar
              key={profile.avatar_token_id ?? "no-avatar"}
              wallet={address}
              displayName={profile.display_name}
              size={40}
            />
          </button>

          {/* Identity */}
          <div className="min-w-0 flex-1 pt-0.5">
            <div className="flex items-center gap-2 mb-0.5">
              <p className="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-violet-400">
                {t.profile}
              </p>
              <WalletBadge />
            </div>
            {profile.display_name && (
              <p className="font-mono text-[11px] text-zinc-200 font-medium truncate mb-0.5">
                {profile.display_name}
              </p>
            )}
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] tracking-widest text-zinc-500 truncate">
                {truncateAddress(address)}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="shrink-0 font-mono text-[8px] uppercase tracking-widest text-zinc-700 hover:text-violet-400 transition-colors"
              >
                {copied ? t.copied : t.copyAddress}
              </button>
              <button
                type="button"
                onClick={() => setQrDialogOpen(true)}
                title="Show QR Code"
                className="shrink-0 font-mono text-[8px] uppercase tracking-widest text-zinc-700 hover:text-violet-400 transition-colors"
              >
                [QR]
              </button>
            </div>
            {profile.completeness && (
              <p className="font-mono text-[8px] text-violet-500 mt-1">
                {fillCopy(pickCopy(lang).profileCompleteness.progressHint, { score: profile.completeness.score })}
              </p>
            )}
          </div>
        </div>

        {/* ── Avatar Selector ── */}
        {avatarSelectorOpen && nfts.length > 0 && (
          <div
            ref={selectorRef}
            className="px-5 py-3 border-b border-violet-800/20 bg-violet-950/20"
          >
            <p className="font-mono text-[10px] text-violet-400 mb-2">{chooseAvatarText}</p>
            <div className="grid grid-cols-4 gap-2">
              {nfts.map((nft) => {
                const isSelected = profile.avatar_token_id === nft.tokenId
                return (
                  <button
                    key={nft.tokenId}
                    type="button"
                    onClick={() => handleSelectAvatar(nft.tokenId)}
                    disabled={savingAvatar}
                    className={`aspect-square overflow-hidden border-2 transition-colors ${
                      isSelected
                        ? "border-[#7c3aed]"
                        : "border-zinc-800 hover:border-violet-700/50"
                    }`}
                  >
                    {nft.image ? (
                      <img
                        src={nft.image}
                        alt={nft.name}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="h-full w-full flex items-center justify-center bg-zinc-900">
                        <span className="font-mono text-[8px] text-zinc-700">#{nft.tokenId}</span>
                      </div>
                    )}
                  </button>
                )
              })}
            </div>
            <div className="flex justify-center mt-3">
              <button
                type="button"
                onClick={() => handleSelectAvatar(null)}
                disabled={savingAvatar || profile.avatar_token_id === undefined}
                className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors disabled:opacity-50"
              >
                {resetText}
              </button>
            </div>
          </div>
        )}

        {/* ── Stats 2×2 ── */}
        <div className="grid grid-cols-2 gap-px bg-violet-800/10 border-b border-violet-800/20">
          {[
            { label: t.statArtifacts, value: nftsLoading ? t.loading : nfts.length },
            { label: t.statPhaseLQ,   value: "—" },
            { label: t.statWorlds,    value: worldsCount ?? t.loading },
            { label: t.statNarratives,value: nfts.length > 0 ? nfts.length : "—" },
          ].map(({ label, value }) => (
            <div key={label} className="bg-zinc-900/80 px-4 py-3 flex flex-col gap-1">
              <span className="font-mono text-[8px] uppercase tracking-[0.2em] text-zinc-500">
                {label}
              </span>
              <span className="font-mono text-[20px] font-medium leading-none text-zinc-100">
                {value}
              </span>
            </div>
          ))}
        </div>

        {/* ── Quick actions ── */}
        <div className="flex gap-px border-b border-violet-800/20">
          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent("open-faucet"))}
            className="flex-1 py-2 font-mono text-[9px] uppercase tracking-widest text-violet-400 hover:text-violet-200 hover:bg-violet-950/30 transition-colors"
          >
            {t.quickRewards}
          </button>
          <button
            type="button"
            onClick={() => { onOpenChange(false); router.push("/signals") }}
            className="flex-1 py-2 font-mono text-[9px] uppercase tracking-widest text-violet-400 hover:text-violet-200 hover:bg-violet-950/30 transition-colors"
          >
            {t.quickSignals}
          </button>
        </div>

        {/* ── Social links ── */}
        <div className="px-5 py-3 border-b border-violet-800/20">
          <div className="flex items-center justify-between mb-2">
            <span className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">
              {t.socialLabel}
            </span>
            {!editing && (
              <div className="flex items-center gap-3">
                {saveMsg && (
                  <span className="font-mono text-[8px] text-violet-500">{saveMsg}</span>
                )}
                <button
                  type="button"
                  onClick={() => { setForm(profile); setEditing(true) }}
                  className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors"
                >
                  {t.edit}
                </button>
              </div>
            )}
          </div>

          {!editing ? (
            /* View mode */
            <SocialChips profile={profile} />
          ) : (
            /* Edit mode */
            <div className="space-y-1.5">
              {SOCIAL_FIELDS.map(({ key, label, ph }) => (
                <div key={key} className="flex items-center gap-2">
                  <label className="w-20 shrink-0 font-mono text-[8px] uppercase tracking-widest text-zinc-600">
                    {label}
                  </label>
                  <input
                    type="text"
                    value={form[key] ?? ""}
                    onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                    placeholder={ph}
                    className="flex-1 h-8 border border-zinc-700 bg-zinc-900 px-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-700 focus:outline-none focus:border-violet-600 transition-colors"
                    maxLength={40}
                  />
                </div>
              ))}
              <div className="flex items-center gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving}
                  className="font-mono text-[8px] uppercase tracking-widest text-violet-400 hover:text-violet-200 transition-colors disabled:opacity-50"
                >
                  {saving ? t.saving : t.save}
                </button>
                <button
                  type="button"
                  onClick={() => { setEditing(false); setForm(profile) }}
                  className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-zinc-400 transition-colors"
                >
                  {t.cancel}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* ── Tabs ── */}
        <div className="flex border-b border-violet-800/20 shrink-0">
          {TABS.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={[
                "flex-1 py-2.5 font-mono text-[10px] uppercase tracking-widest transition-colors",
                tab === id
                  ? "text-violet-300 border-b-2 border-violet-500 -mb-px"
                  : "text-zinc-600 hover:text-zinc-400",
              ].join(" ")}
            >
              {label}
            </button>
          ))}
        </div>

        {/* ── Tab content ── */}
        <div className="flex-1 overflow-y-auto px-4 py-3 min-h-0">
          {tab === "artifacts" && (
            nftsLoading ? (
              <p className="font-mono text-[9px] text-zinc-600 pt-2">{t.loading}</p>
            ) : nfts.length === 0 ? (
              <p className="font-mono text-[9px] text-zinc-600 pt-2">{t.noArtifacts}</p>
            ) : (
              <div className="grid grid-cols-3 gap-2">
                {nfts.map((nft) => (
                  <div key={nft.tokenId} className="group flex flex-col gap-1">
                    <div className="aspect-square overflow-hidden border border-zinc-800 bg-zinc-900 group-hover:border-violet-700/50 transition-colors">
                      {nft.image ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={nft.image} alt={nft.name} className="h-full w-full object-cover" />
                      ) : (
                        <div className="h-full w-full flex items-center justify-center">
                          <span className="font-mono text-[8px] text-zinc-700">#{nft.tokenId}</span>
                        </div>
                      )}
                    </div>
                    <p className="font-mono text-[8px] text-zinc-600 truncate leading-tight">
                      {nft.name}
                    </p>
                  </div>
                ))}
              </div>
            )
          )}

          {tab === "rewards" && (
            <div className="pt-2 space-y-1">
              <a
                href="/faucet"
                className="block font-mono text-[9px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors"
              >
                → FAUCET / REWARDS
              </a>
            </div>
          )}

          {tab === "offers" && <OffersTab address={address} t={t} />}

          {tab === "achievements" && <AchievementsTab address={address} t={t} lang={lang} />}

          {tab === "search" && <SearchTab t={t} viewerAddress={address} />}
        </div>

        {/* ── Disconnect ── */}
        <div className="px-5 py-3 border-t border-violet-800/20 shrink-0">
          <button
            type="button"
            onClick={handleDisconnect}
            className="font-mono text-[9px] uppercase tracking-widest text-red-400/60 hover:text-red-400 transition-colors"
          >
            {t.disconnect}
          </button>
        </div>

        <QrCodeDialog
          open={qrDialogOpen}
          onOpenChange={setQrDialogOpen}
          mode="receive"
          address={address}
        />
      </SheetContent>
    </Sheet>
  )
}
