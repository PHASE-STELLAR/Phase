"use client"

import { useEffect, useState } from "react"

type AchievementEntry = {
  id: string
  unlocked_at: number
  tx_evidence?: string
}

export type AchievementsTabCopy = {
  achievementsTitle: string
  achievementsUnlocked: string
  achievementsLocked: string
  achievementsEmpty: string
  achievementsProgress: string
  achievementsTimeline: string
}

const ALL_ACHIEVEMENT_IDS = [
  "first_mint", "collector_5", "collector_10", "first_collection",
  "world_builder", "narrator_10", "signal_pioneer", "community_voice",
  "connector_10", "daily_streak_7", "daily_streak_30", "phaselq_100",
] as const

const ACHIEVEMENT_META: Record<string, { name: string; icon: string; desc_en: string; desc_es: string }> = {
  first_mint:       { name: "First Artifact",   icon: "◈", desc_en: "Minted first artifact",        desc_es: "Primer artefacto forjado" },
  collector_5:      { name: "Collector ×5",      icon: "◈", desc_en: "5 artifacts minted",           desc_es: "5 artefactos forjados" },
  collector_10:     { name: "Collector ×10",     icon: "◈", desc_en: "10 artifacts minted",          desc_es: "10 artefactos forjados" },
  first_collection: { name: "Forge Master",      icon: "◆", desc_en: "Created a collection",         desc_es: "Creaste una colección" },
  world_builder:    { name: "World Builder",     icon: "◆", desc_en: "Created a narrative world",    desc_es: "Creaste un mundo narrativo" },
  narrator_10:      { name: "Narrator ×10",      icon: "◉", desc_en: "Generated 10 narratives",      desc_es: "10 narrativas generadas" },
  signal_pioneer:   { name: "Signal Pioneer",    icon: "◉", desc_en: "Posted first signal",          desc_es: "Primera señal publicada" },
  community_voice:  { name: "Community Voice",   icon: "◉", desc_en: "Received 25 upvotes",          desc_es: "25 votos recibidos" },
  connector_10:     { name: "Connector ×10",     icon: "◉", desc_en: "10 followers",                 desc_es: "10 seguidores" },
  daily_streak_7:   { name: "Streak ×7",         icon: "◈", desc_en: "7-day daily streak",           desc_es: "Racha de 7 días" },
  daily_streak_30:  { name: "Streak ×30",        icon: "◈", desc_en: "30-day daily streak",          desc_es: "Racha de 30 días" },
  phaselq_100:      { name: "PHASELQ ×100",      icon: "◈", desc_en: "Earned 100+ PHASELQ",          desc_es: "100+ PHASELQ ganados" },
}

type TimelineEntry = {
  id: string
  name: string
  unlocked_at: number
}

export function AchievementsTab({ address, t, lang }: { address: string; t: AchievementsTabCopy; lang: string }) {
  const [unlocked, setUnlocked] = useState<AchievementEntry[]>([])
  const [timeline, setTimeline] = useState<TimelineEntry[] | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    fetch(`/api/achievements?wallet=${encodeURIComponent(address)}`)
      .then((r) => r.json() as Promise<{ achievements?: AchievementEntry[]; timeline?: TimelineEntry[] }>)
      .then((data) => {
        if (cancelled) return
        setUnlocked(data.achievements ?? [])
        setTimeline(data.timeline ?? null)
      })
      .catch(() => { if (!cancelled) { setUnlocked([]); setTimeline(null) } })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [address])

  if (loading) return <p className="font-mono text-[9px] text-zinc-600 pt-2">···</p>

  const unlockedIds = new Set(unlocked.map((a) => a.id))
  const unlockedList = ALL_ACHIEVEMENT_IDS.filter((id) => unlockedIds.has(id))
  const lockedList   = ALL_ACHIEVEMENT_IDS.filter((id) => !unlockedIds.has(id))

  function BadgeCard({ id, lit }: { id: string; lit: boolean }) {
    const meta = ACHIEVEMENT_META[id]
    if (!meta) return null
    const desc = lang === "es" ? meta.desc_es : meta.desc_en
    return (
      <div
        className="flex items-center gap-2 border p-2 transition-colors"
        style={{
          borderColor: lit ? "rgba(124,58,237,0.4)" : "rgba(63,63,70,0.4)",
          background: lit ? "rgba(124,58,237,0.06)" : "rgba(24,24,27,0.5)",
        }}
      >
        <span
          className="shrink-0 font-mono text-[14px] leading-none"
          style={{ color: lit ? "#a78bfa" : "#3f3f46" }}
        >
          {meta.icon}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-mono text-[9px] font-medium truncate" style={{ color: lit ? "#c4b5fd" : "#52525b" }}>
            {meta.name}
          </p>
          <p className="font-mono text-[8px] truncate" style={{ color: lit ? "#71717a" : "#3f3f46" }}>
            {desc}
          </p>
        </div>
        {lit && (
          <span className="shrink-0 font-mono text-[7px]" style={{ color: "#7c3aed" }}>✓</span>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3 pt-1">
      {/* Timeline (phase-114) */}
      {timeline && timeline.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">
            {t.achievementsTimeline}
          </p>
          <div className="flex flex-col gap-0 border-l pl-2.5" style={{ borderColor: "rgba(124,58,237,0.3)" }}>
            {timeline.map((event) => {
              const meta = ACHIEVEMENT_META[event.id]
              const date = new Date(event.unlocked_at)
              return (
                <div key={`${event.id}-${event.unlocked_at}`} className="relative py-1.5">
                  <span
                    className="absolute -left-[13px] top-2 h-1.5 w-1.5 rounded-full"
                    style={{ background: "#7c3aed" }}
                  />
                  <p className="font-mono text-[9px] font-medium" style={{ color: "#c4b5fd" }}>
                    {meta?.icon ?? "◈"} {event.name}
                  </p>
                  <p className="font-mono text-[8px]" style={{ color: "#71717a" }}>
                    {date.toLocaleDateString(lang === "es" ? "es-ES" : "en-US")}
                  </p>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Unlocked */}
      {unlockedList.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">
            {t.achievementsUnlocked} — {unlockedList.length}
          </p>
          {unlockedList.map((id) => <BadgeCard key={id} id={id} lit={true} />)}
        </div>
      )}

      {/* Locked */}
      {lockedList.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <p className="font-mono text-[8px] uppercase tracking-widest text-zinc-700">
            {t.achievementsLocked}
          </p>
          {lockedList.map((id) => <BadgeCard key={id} id={id} lit={false} />)}
        </div>
      )}

      {unlockedList.length === 0 && lockedList.length === 0 && (
        <p className="font-mono text-[9px] text-zinc-700">{t.achievementsEmpty}</p>
      )}
    </div>
  )
}
