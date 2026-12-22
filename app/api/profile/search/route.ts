import { NextRequest, NextResponse } from "next/server"
import { readFile } from "node:fs/promises"
import { serverDataJsonPath } from "@/lib/server-data-paths"
import { isSearchAnalyticsEnabled, recordSearchQuery, searchQueryHash } from "@/lib/search-query-log"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { updateStore, readJsonFile } from "@/lib/json-store"
import type { ProfileData } from "@/lib/profile-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type ProfileStore = Record<string, ProfileData>
type NarrativesStore = Record<string, { collection_id: number }>
type WorldCollectionsStore = Record<string, { world_name: string }>
type NftListingsFile = { listings?: Array<{ tokenId?: number; seller?: string; collectionId?: number }> }
type FollowStore = Record<string, { following: string[] }>

type SearchMetricsStore = {
  searches_total: number
  queries_rejected: number
}

export type SearchResult = {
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

function isPhase285Enabled(): boolean {
  return isFeatureEnabled("phase-285")
}

const QUERY_MAX_LENGTH = 100
const RESULT_MAX_SIZE = 10
const RATE_LIMIT_PER_SESSION = { requests: 10, windowMs: 60000 }

type SessionRateLimit = { count: number; resetAt: number }
const sessionRateLimits = new Map<string, SessionRateLimit>()

async function readJson<T extends object>(filePath: string): Promise<T> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as T
  } catch {
    return {} as T
  }
}

function checkSessionRateLimit(sessionId: string, now: number): { allowed: boolean; retryAfterMs: number } {
  const key = sessionId
  const bucket = sessionRateLimits.get(key)

  if (!bucket || bucket.resetAt <= now) {
    sessionRateLimits.set(key, { count: 1, resetAt: now + RATE_LIMIT_PER_SESSION.windowMs })
    return { allowed: true, retryAfterMs: 0 }
  }

  if (bucket.count >= RATE_LIMIT_PER_SESSION.requests) {
    return { allowed: false, retryAfterMs: bucket.resetAt - now }
  }

  bucket.count++
  return { allowed: true, retryAfterMs: 0 }
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams
  const q = (params.get("q") ?? "").trim().toLowerCase()
  const cursor = params.get("cursor")?.trim() || null
  const requestedFilter = params.get("filter") ?? "all"
  const filter = ["all", "collectors", "world_creators", "following"].includes(requestedFilter)
    ? requestedFilter
    : "all"
  const viewer = params.get("viewer")?.trim() || null

  const now = Date.now()
  const sessionId = request.nextUrl.searchParams.get("sid")?.trim() || "anonymous"

  if (isPhase285Enabled()) {
    const rateLimit = checkSessionRateLimit(sessionId, now)
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: "Rate limit exceeded. Too many search requests." },
        {
          status: 429,
          headers: { "Retry-After": String(Math.ceil(rateLimit.retryAfterMs / 1000)) }
        }
      )
    }

    if (q.length > QUERY_MAX_LENGTH) {
      void updateStore<SearchMetricsStore>("profileSearchMetrics", (store) => {
        store.queries_rejected = (store.queries_rejected ?? 0) + 1
      }).catch(() => {})
      return NextResponse.json(
        { error: "Query too long. Maximum 100 characters." },
        { status: 400 }
      )
    }
  }

  const [profiles, narratives, worldCollections, listingsFile, follows] = await Promise.all([
    readJson<ProfileStore>(serverDataJsonPath("profileSocials")),
    readJson<NarrativesStore>(serverDataJsonPath("worldNarratives")),
    readJson<WorldCollectionsStore>(serverDataJsonPath("worldCollections")),
    readJson<NftListingsFile>(serverDataJsonPath("nftListings")),
    readJson<FollowStore>(serverDataJsonPath("profileFollows")),
  ])

  // Build wallet → artifact_count from listings
  const walletArtifactCount = new Map<string, number>()
  // Build wallet → first world collection data
  const walletWorldName = new Map<string, string>()

  // tokenId → collection_id from narratives
  const tokenCollectionId = new Map<number, number>()
  for (const [tokenId, data] of Object.entries(narratives)) {
    tokenCollectionId.set(Number(tokenId), data.collection_id)
  }

  // seller → collectionIds from listings; cross-ref with narratives to find worlds
  for (const listing of listingsFile.listings ?? []) {
    if (typeof listing.seller !== "string" || typeof listing.tokenId !== "number") continue
    const seller = listing.seller
    walletArtifactCount.set(seller, (walletArtifactCount.get(seller) ?? 0) + 1)
    // If this token has a narrative, this seller is a world creator
    const colId = tokenCollectionId.get(listing.tokenId)
    if (colId !== undefined && !walletWorldName.has(seller)) {
      const worldName = worldCollections[String(colId)]?.world_name
      if (worldName) walletWorldName.set(seller, worldName)
    }
  }

  // Viewer's following set
  const viewerFollowing = new Set<string>(viewer ? (follows[viewer]?.following ?? []) : [])

  // Total collector count
  const totalCollectors = Object.keys(profiles).length

  // Build results from profiles with cursor-based pagination
  const allResults: SearchResult[] = []
  const sortedWallets = Object.keys(profiles).sort()
  const cursorIndex = cursor ? Math.max(0, sortedWallets.indexOf(cursor)) : 0
  const pageSize = isPhase285Enabled() ? RESULT_MAX_SIZE : 10

  for (let i = cursorIndex; i < sortedWallets.length && allResults.length < pageSize; i++) {
    const wallet = sortedWallets[i]!
    const data = profiles[wallet]!

    const name = (data.display_name ?? "").toLowerCase()
    const twitter = (data.twitter ?? "").toLowerCase()
    const discord = (data.discord ?? "").toLowerCase()
    const walletLower = wallet.toLowerCase()

    const matchesQuery =
      q.length < 2 ||
      name.includes(q) ||
      twitter.includes(q) ||
      discord.includes(q) ||
      walletLower.startsWith(q)

    if (!matchesQuery) continue

    const artifactCount = walletArtifactCount.get(wallet) ?? 0
    const worldName = walletWorldName.get(wallet) ?? null
    const hasWorld = worldName !== null
    const isFollowing = viewerFollowing.has(wallet)

    // Apply filter
    if (filter === "collectors" && artifactCount === 0) continue
    if (filter === "world_creators" && !hasWorld) continue
    if (filter === "following" && !isFollowing) continue

    allResults.push({
      wallet,
      display_name: data.display_name ?? null,
      twitter: data.twitter ?? null,
      discord: data.discord ?? null,
      telegram: data.telegram ?? null,
      artifact_count: artifactCount,
      has_world: hasWorld,
      world_name: worldName,
      is_following: isFollowing,
    })
  }

  // Sort by artifact_count desc
  allResults.sort((a, b) => b.artifact_count - a.artifact_count)

  const results = allResults.slice(0, pageSize)
  const nextCursor = results.length > 0 ? results[results.length - 1]!.wallet : null

  if (isPhase285Enabled()) {
    void updateStore<SearchMetricsStore>("profileSearchMetrics", (store) => {
      store.searches_total = (store.searches_total ?? 0) + 1
    }).catch(() => {})
  }

  // Suggested: top 5 by artifact_count when no query
  const suggested: SearchResult[] = []
  if (q.length < 2 && filter === "all" && !cursor) {
    const sortedByArtifacts = [...sortedWallets]
      .map((w) => ({
        wallet: w,
        artifactCount: walletArtifactCount.get(w) ?? 0,
      }))
      .sort((a, b) => b.artifactCount - a.artifactCount)
      .slice(0, 5)

    for (const { wallet } of sortedByArtifacts) {
      const data = profiles[wallet]!
      const worldName = walletWorldName.get(wallet) ?? null
      suggested.push({
        wallet,
        display_name: data.display_name ?? null,
        twitter: data.twitter ?? null,
        discord: data.discord ?? null,
        telegram: data.telegram ?? null,
        artifact_count: walletArtifactCount.get(wallet) ?? 0,
        has_world: worldName !== null,
        world_name: worldName,
        is_following: viewerFollowing.has(wallet),
      })
    }
  }

  // Spike 613 (phase-175): non-blocking hashed query log. q<2 chars matches
  // everything (browse), so only real queries (q>=2) are logged.
  if (q.length >= 2 && isSearchAnalyticsEnabled()) {
    const correctedFrom = request.nextUrl.searchParams.get("q0")?.trim() || undefined
    void recordSearchQuery({
      surface: "profile",
      kind: "query",
      query_hash: searchQueryHash(q),
      result_count: results.length,
      session_id: request.nextUrl.searchParams.get("sid")?.trim() || undefined,
      corrected_from_hash: correctedFrom ? searchQueryHash(correctedFrom) : undefined,
    }).catch(() => undefined)
  }

  return NextResponse.json({ results, suggested, totalCollectors, nextCursor })
}
