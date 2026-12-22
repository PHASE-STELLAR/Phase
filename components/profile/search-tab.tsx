"use client"

import { useCallback, useEffect, useState } from "react"
import { WalletAvatar } from "@/components/wallet-avatar"
import { SocialChips } from "@/components/profile/social-chips"

type SearchResult = {
  wallet: string
  display_name: string | null
  twitter: string | null
  discord: string | null
  telegram: string | null
  artifact_count: number
  has_world: boolean
  world_name: string | null
  is_following: boolean
}

type SearchFilter = "all" | "collectors" | "world_creators" | "following"

export type SearchCopy = {
  searchPlaceholder: string
  searchInitial: string
  searchNoResults: string
  searchSearching: string
  viewProfile: string
  filterAll: string
  filterCollectors: string
  filterWorldCreators: string
  filterFollowing: string
  suggested: string
  totalCollectors: string
  viewAll: string
}

function SkeletonCard() {
  return (
    <div className="flex items-start gap-2 border border-zinc-800 bg-zinc-900/60 p-2 animate-pulse">
      <div className="h-9 w-9 shrink-0 rounded-full bg-zinc-800" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 pt-1">
        <div className="h-2 w-24 rounded bg-zinc-800" />
        <div className="h-1.5 w-16 rounded bg-zinc-800/70" />
        <div className="h-1.5 w-20 rounded bg-zinc-800/50" />
      </div>
    </div>
  )
}

function SearchResultCard({ r, t }: { r: SearchResult; t: SearchCopy }) {
  const name = r.display_name ?? `${r.wallet.slice(0, 4)}…${r.wallet.slice(-4)}`
  return (
    <div className="flex items-start gap-2 border border-zinc-800 bg-zinc-900/60 p-2">
      <WalletAvatar wallet={r.wallet} displayName={r.display_name ?? undefined} size={36} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="font-mono text-[10px] font-medium text-zinc-200 truncate">{name}</span>
          <span
            className="shrink-0 font-mono text-[7px] px-1 py-0.5"
            style={{ background: "#EEEDFE", color: "#534AB7" }}
          >
            ✓ WALLET
          </span>
          {r.artifact_count > 0 && (
            <span
              className="shrink-0 font-mono text-[7px] px-1 py-0.5"
              style={{ background: "#E1F5EE", color: "#0F6E56" }}
            >
              ◈ COLLECTOR
            </span>
          )}
        </div>
        <span className="font-mono text-[8px] text-zinc-600 truncate">
          {r.wallet.slice(0, 6)}…{r.wallet.slice(-4)}
        </span>
        {r.has_world && r.world_name && (
          <span
            className="inline-flex self-start font-mono text-[7px] px-1 py-0.5 truncate max-w-full"
            style={{ background: "rgba(124,58,237,0.15)", color: "#a78bfa" }}
          >
            ◆ {r.world_name}
          </span>
        )}
        <SocialChips profile={{
          display_name: r.display_name ?? undefined,
          twitter: r.twitter ?? undefined,
          discord: r.discord ?? undefined,
          telegram: r.telegram ?? undefined,
        }} />
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        {r.artifact_count > 0 && (
          <span className="font-mono text-[9px] text-zinc-500">{r.artifact_count}</span>
        )}
        <a
          href={`/profile/${r.wallet}`}
          className="font-mono text-[8px] uppercase tracking-widest text-violet-500 hover:text-violet-300 transition-colors"
        >
          {t.viewProfile}
        </a>
      </div>
    </div>
  )
}

export function SearchTab({ t, viewerAddress }: { t: SearchCopy; viewerAddress: string }) {
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<SearchFilter>("all")
  const [results, setResults] = useState<SearchResult[]>([])
  const [suggested, setSuggested] = useState<SearchResult[]>([])
  const [totalCollectors, setTotalCollectors] = useState<number | null>(null)
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)

  const fetchResults = useCallback(
    (q: string, f: SearchFilter) => {
      setSearching(true)
      const params = new URLSearchParams({ q, filter: f })
      if (viewerAddress) params.set("viewer", viewerAddress)
      fetch(`/api/profile/search?${params.toString()}`)
        .then((r) => r.json())
        .then((data: { results?: SearchResult[]; suggested?: SearchResult[]; totalCollectors?: number }) => {
          setResults(data.results ?? [])
          setSuggested(data.suggested ?? [])
          setTotalCollectors(data.totalCollectors ?? null)
          setSearched(true)
        })
        .catch(() => setResults([]))
        .finally(() => setSearching(false))
    },
    [viewerAddress],
  )

  // Trigger on filter change immediately
  useEffect(() => {
    fetchResults(query, filter)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter])

  // Debounce on query change
  useEffect(() => {
    const timer = setTimeout(() => fetchResults(query, filter), 300)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query])

  const filters: { id: SearchFilter; label: string }[] = [
    { id: "all", label: t.filterAll },
    { id: "collectors", label: t.filterCollectors },
    { id: "world_creators", label: t.filterWorldCreators },
    { id: "following", label: t.filterFollowing },
  ]

  const activeStyle = {
    borderColor: "rgba(124,58,237,0.5)",
    color: "#a78bfa",
    background: "rgba(124,58,237,0.1)",
  }

  const showSuggested = !searching && !searched && suggested.length > 0
  const showResults = searched && results.length > 0
  const showEmpty = !searching && searched && results.length === 0

  return (
    <div className="flex flex-col gap-2 pt-1">
      {/* Search input */}
      <div className="relative">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t.searchPlaceholder}
          className="w-full border border-zinc-700 bg-zinc-900 px-2 py-1.5 pr-7 font-mono text-[10px] text-zinc-200 placeholder:text-zinc-700 focus:outline-none focus:border-violet-600 transition-colors"
        />
        <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-zinc-600 text-[11px]">
          ⌕
        </span>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap gap-1">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => setFilter(f.id)}
            className="border px-1.5 py-0.5 font-mono text-[7px] uppercase tracking-widest transition-colors"
            style={
              filter === f.id
                ? activeStyle
                : { borderColor: "rgba(113,113,122,0.3)", color: "#71717a" }
            }
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Loading skeletons */}
      {searching && (
        <div className="flex flex-col gap-2">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
        </div>
      )}

      {/* Suggested collectors */}
      {!searching && showSuggested && (
        <>
          <p className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">{t.suggested}</p>
          <div className="flex flex-col gap-2">
            {suggested.map((r) => <SearchResultCard key={r.wallet} r={r} t={t} />)}
          </div>
        </>
      )}

      {/* Results */}
      {!searching && showResults && (
        <div className="flex flex-col gap-2">
          {results.map((r) => <SearchResultCard key={r.wallet} r={r} t={t} />)}
        </div>
      )}

      {/* Empty */}
      {showEmpty && (
        <div className="flex flex-col gap-1 py-2">
          <p className="font-mono text-[9px] text-zinc-600">{t.searchNoResults}</p>
          <p className="font-mono text-[8px] text-zinc-700">No collectors match your search</p>
        </div>
      )}

      {/* Footer */}
      {totalCollectors !== null && (
        <div className="flex items-center justify-between border-t border-zinc-800/60 pt-2 mt-1">
          <span className="font-mono text-[8px] text-zinc-700">
            {totalCollectors} {t.totalCollectors}
          </span>
          <a
            href="/profile"
            className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors"
          >
            {t.viewAll} ↗
          </a>
        </div>
      )}
    </div>
  )
}
