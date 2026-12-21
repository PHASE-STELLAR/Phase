/**
 * Profile trust bundle (spike 517 / issue #382, flag phase-291).
 *
 * One read that tells a viewer how much to trust a profile: who it claims to
 * be (display name, socials, handle), where its avatar comes from, and whether
 * the "verified artist" badge still matches the on-chain attestation.
 *
 * Every source has an explicit failure policy:
 * - Local sidecars (profile, handle, badge) are REQUIRED. If one cannot be
 *   read, the whole bundle is refused (503) rather than served with a hole a
 *   viewer would read as "no badge" or "no handle".
 * - The on-chain attestation is DEGRADABLE. When Soroban RPC is unreachable or
 *   slow the bundle is still served, marked `degraded`, and the badge is shown
 *   as unconfirmed. "Unavailable" never counts as verified and never as revoked.
 *
 * The badge is only a cache of the chain (see lib/artist-attestation.ts); a
 * badge the chain no longer confirms is reported as a mismatch and not shown
 * as verified.
 */

import { createHash } from "node:crypto"
import type { ProfileData, ProfileHandleRecord } from "@/lib/profile-store"
import type { ArtistBadge, OnChainAttestationResult } from "@/lib/artist-attestation"

export const TRUST_BUNDLE_VERSION = 1
/** A handle changed within this window is flagged, so a fresh rename is visible. */
export const HANDLE_RECENT_CHANGE_MS = 7 * 24 * 60 * 60 * 1000
/** Upper bound on the on-chain read; past it the bundle degrades instead of waiting. */
export const ONCHAIN_READ_TIMEOUT_MS = 2_500

export type TrustBundleDeps = {
  getProfile(wallet: string): Promise<ProfileData | null>
  getHandle(wallet: string): Promise<ProfileHandleRecord | null>
  getBadge(wallet: string): Promise<ArtistBadge | null>
  checkOnChainAttestation(wallet: string): Promise<OnChainAttestationResult>
  now?: () => number
  onchainTimeoutMs?: number
}

export type TrustLevel =
  /** badge present and the chain confirms it */
  | "verified_artist"
  /** badge present but the chain could not be reached */
  | "verified_artist_unconfirmed"
  /** the chain attests the artist; the badge cache is missing */
  | "attested_onchain"
  | "unverified"

export type TrustWarning = "attestation_mismatch" | "attestation_unavailable" | "handle_recently_changed"

export type AvatarProvenance =
  | { kind: "none" }
  | { kind: "phase_nft"; token_id: number }
  | { kind: "ipfs"; uri: string; content_addressed: true }
  | { kind: "external_url"; content_addressed: false }

export type ProfileTrustBundle = {
  version: typeof TRUST_BUNDLE_VERSION
  wallet: string
  identity: {
    display_name: string | null
    handle: string | null
    handle_updated_at: number | null
    socials: { twitter: string | null; discord: string | null; telegram: string | null }
    completeness: number
  }
  avatar: AvatarProvenance
  artist: {
    level: TrustLevel
    badge_verified_at: number | null
    onchain: OnChainAttestationResult
  }
  warnings: TrustWarning[]
  degraded: boolean
  sources: Record<"profile" | "handle" | "badge" | "onchain_attestation", "ok" | "absent" | "unavailable">
}

export class TrustBundleUnavailableError extends Error {
  constructor(readonly source: "profile" | "handle" | "badge") {
    super(`Trust bundle source unavailable: ${source}`)
    this.name = "TrustBundleUnavailableError"
  }
}

async function required<T>(source: "profile" | "handle" | "badge", read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch {
    throw new TrustBundleUnavailableError(source)
  }
}

async function degradable(read: () => Promise<OnChainAttestationResult>, timeoutMs: number): Promise<OnChainAttestationResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read().catch(() => "unavailable" as const),
      new Promise<OnChainAttestationResult>((resolve) => {
        timer = setTimeout(() => resolve("unavailable"), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function avatarProvenance(profile: ProfileData | null): AvatarProvenance {
  if (profile?.avatar_token_id !== undefined && Number.isSafeInteger(profile.avatar_token_id)) {
    return { kind: "phase_nft", token_id: profile.avatar_token_id }
  }
  const url = profile?.avatar_image_url?.trim()
  if (!url) return { kind: "none" }
  if (/^ipfs:\/\/[a-z0-9]+/i.test(url)) return { kind: "ipfs", uri: url, content_addressed: true }
  // An http(s) URL can change under the same address; its contents are not
  // part of the trust claim, so the URL itself is not echoed.
  return { kind: "external_url", content_addressed: false }
}

function artistLevel(badge: ArtistBadge | null, onchain: OnChainAttestationResult): { level: TrustLevel; warnings: TrustWarning[] } {
  if (badge) {
    if (onchain === "verified") return { level: "verified_artist", warnings: [] }
    if (onchain === "unavailable") return { level: "verified_artist_unconfirmed", warnings: ["attestation_unavailable"] }
    return { level: "unverified", warnings: ["attestation_mismatch"] }
  }
  if (onchain === "verified") return { level: "attested_onchain", warnings: [] }
  return { level: "unverified", warnings: onchain === "unavailable" ? ["attestation_unavailable"] : [] }
}

export async function buildProfileTrustBundle(wallet: string, deps: TrustBundleDeps): Promise<ProfileTrustBundle> {
  const now = deps.now?.() ?? Date.now()
  const [profile, handle, badge, onchain] = await Promise.all([
    required("profile", () => deps.getProfile(wallet)),
    required("handle", () => deps.getHandle(wallet)),
    required("badge", () => deps.getBadge(wallet)),
    degradable(() => deps.checkOnChainAttestation(wallet), deps.onchainTimeoutMs ?? ONCHAIN_READ_TIMEOUT_MS),
  ])

  const artist = artistLevel(badge, onchain)
  const warnings: TrustWarning[] = [...artist.warnings]
  if (handle && now - handle.updatedAt < HANDLE_RECENT_CHANGE_MS) warnings.push("handle_recently_changed")

  const filled = [profile?.display_name, profile?.twitter, profile?.discord, profile?.telegram].filter((v) => Boolean(v?.trim())).length
  const hasAvatar = profile?.avatar_token_id !== undefined || Boolean(profile?.avatar_image_url?.trim())

  return {
    version: TRUST_BUNDLE_VERSION,
    wallet,
    identity: {
      display_name: profile?.display_name?.trim() || null,
      handle: handle?.handle ?? null,
      handle_updated_at: handle?.updatedAt ?? null,
      socials: {
        twitter: profile?.twitter?.trim() || null,
        discord: profile?.discord?.trim() || null,
        telegram: profile?.telegram?.trim() || null,
      },
      completeness: Math.round(((filled + (hasAvatar ? 1 : 0)) / 5) * 100),
    },
    avatar: avatarProvenance(profile),
    artist: {
      level: artist.level,
      badge_verified_at: badge?.verifiedAt ?? null,
      onchain,
    },
    warnings,
    degraded: onchain === "unavailable",
    sources: {
      profile: profile ? "ok" : "absent",
      handle: handle ? "ok" : "absent",
      badge: badge ? "ok" : "absent",
      onchain_attestation: onchain === "unavailable" ? "unavailable" : "ok",
    },
  }
}

/**
 * Strong validator over the bundle's content. A degraded bundle gets a
 * different tag from the confirmed one, so a cache never serves "unconfirmed"
 * after the chain answered.
 */
export function trustBundleEtag(bundle: ProfileTrustBundle): string {
  return `"tb${TRUST_BUNDLE_VERSION}-${createHash("sha256").update(JSON.stringify(bundle)).digest("base64url").slice(0, 32)}"`
}

/** RFC 9110 If-None-Match: `*` or any listed tag (weak comparison). */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
  if (!header) return false
  if (header.trim() === "*") return true
  const bare = etag.replace(/^W\//, "")
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === bare)
}
