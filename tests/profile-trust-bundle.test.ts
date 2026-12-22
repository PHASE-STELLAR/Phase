/**
 * Spike 517 / issue #382 — profile trust bundle.
 *
 * Run: npx vitest run tests/profile-trust-bundle.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Keypair } from "@stellar/stellar-sdk"

import {
  avatarProvenance,
  buildProfileTrustBundle,
  HANDLE_RECENT_CHANGE_MS,
  ifNoneMatchHits,
  trustBundleEtag,
  TrustBundleUnavailableError,
  type TrustBundleDeps,
} from "@/lib/profile-trust-bundle"
import { HANDLE_RELEASE_HOLD_MS, saveProfileHandle } from "@/lib/profile-store"
import { updateStore } from "@/lib/json-store"
import { getSecurityCounter, resetSecurityCounters } from "@/lib/security-counters"

const WALLET = Keypair.random().publicKey()
const NOW = Date.UTC(2026, 11, 21)
const badge = { wallet: WALLET, verifiedAt: NOW - 1000 } as never

function deps(overrides: Partial<TrustBundleDeps> = {}): TrustBundleDeps {
  return {
    getProfile: async () => ({ display_name: "Nova", twitter: "@nova", avatar_image_url: "ipfs://bafyavatar", updated_at: NOW }),
    getHandle: async () => ({ walletAddress: WALLET, handle: "nova", updatedAt: NOW - 30 * 24 * 3600_000 }),
    getBadge: async () => badge,
    checkOnChainAttestation: async () => "verified",
    now: () => NOW,
    ...overrides,
  }
}

describe("trust levels (spike 517)", () => {
  it("a badge the chain confirms is verified", async () => {
    const bundle = await buildProfileTrustBundle(WALLET, deps())
    expect(bundle.artist.level).toBe("verified_artist")
    expect(bundle.degraded).toBe(false)
    expect(bundle.warnings).toEqual([])
    expect(bundle.identity).toMatchObject({ display_name: "Nova", handle: "nova", completeness: 60 })
    expect(bundle.avatar).toEqual({ kind: "ipfs", uri: "ipfs://bafyavatar", content_addressed: true })
  })

  it("a badge the chain no longer confirms is a mismatch, never verified", async () => {
    const bundle = await buildProfileTrustBundle(WALLET, deps({ checkOnChainAttestation: async () => "not_attested" }))
    expect(bundle.artist.level).toBe("unverified")
    expect(bundle.warnings).toContain("attestation_mismatch")
  })

  it("an unreachable chain degrades: badge shown as unconfirmed, never as verified or revoked", async () => {
    const bundle = await buildProfileTrustBundle(WALLET, deps({ checkOnChainAttestation: async () => { throw new Error("rpc down") } }))
    expect(bundle.artist.level).toBe("verified_artist_unconfirmed")
    expect(bundle.degraded).toBe(true)
    expect(bundle.sources.onchain_attestation).toBe("unavailable")
    expect(bundle.warnings).toEqual(["attestation_unavailable"])
  })

  it("a slow chain read is cut off at the timeout instead of holding the request", async () => {
    const started = Date.now()
    const bundle = await buildProfileTrustBundle(
      WALLET,
      deps({ checkOnChainAttestation: () => new Promise(() => {}), onchainTimeoutMs: 50 }),
    )
    expect(Date.now() - started).toBeLessThan(1000)
    expect(bundle.artist.onchain).toBe("unavailable")
  })

  it("an attested artist without a cached badge is attested_onchain", async () => {
    const bundle = await buildProfileTrustBundle(WALLET, deps({ getBadge: async () => null }))
    expect(bundle.artist.level).toBe("attested_onchain")
  })

  it("a local store failure denies the whole bundle instead of serving a hole", async () => {
    for (const key of ["getProfile", "getHandle", "getBadge"] as const) {
      await expect(
        buildProfileTrustBundle(WALLET, deps({ [key]: async () => { throw new Error("EIO") } })),
      ).rejects.toBeInstanceOf(TrustBundleUnavailableError)
    }
  })

  it("flags a handle changed in the last week", async () => {
    const bundle = await buildProfileTrustBundle(
      WALLET,
      deps({ getHandle: async () => ({ walletAddress: WALLET, handle: "nova", updatedAt: NOW - HANDLE_RECENT_CHANGE_MS + 1000 }) }),
    )
    expect(bundle.warnings).toContain("handle_recently_changed")
  })

  it("an external avatar URL is not echoed or treated as content-addressed", () => {
    expect(avatarProvenance({ avatar_image_url: "https://cdn.example/a.png", updated_at: 1 })).toEqual({
      kind: "external_url",
      content_addressed: false,
    })
    expect(avatarProvenance({ avatar_token_id: 42, updated_at: 1 })).toEqual({ kind: "phase_nft", token_id: 42 })
    expect(avatarProvenance(null)).toEqual({ kind: "none" })
  })
})

describe("ETag (spike 517)", () => {
  it("changes when trust changes and matches If-None-Match", async () => {
    const confirmed = await buildProfileTrustBundle(WALLET, deps())
    const degraded = await buildProfileTrustBundle(WALLET, deps({ checkOnChainAttestation: async () => "unavailable" }))
    const tag = trustBundleEtag(confirmed)
    expect(trustBundleEtag(await buildProfileTrustBundle(WALLET, deps()))).toBe(tag)
    expect(trustBundleEtag(degraded)).not.toBe(tag)
    expect(ifNoneMatchHits(tag, tag)).toBe(true)
    expect(ifNoneMatchHits(`"other", W/${tag}`, tag)).toBe(true)
    expect(ifNoneMatchHits("*", tag)).toBe(true)
    expect(ifNoneMatchHits(null, tag)).toBe(false)
  })
})

describe("handle release hold (spike 517, phase-291)", () => {
  const alice = Keypair.random().publicKey()
  const mallory = Keypair.random().publicKey()

  beforeEach(async () => {
    process.env.FEATURE_PHASE_291 = "1"
    resetSecurityCounters()
    await updateStore<Record<string, unknown>>("artistProfiles", (s) => { for (const k of Object.keys(s)) delete s[k] })
    await updateStore<Record<string, unknown>>("profileHandleHolds", (s) => { for (const k of Object.keys(s)) delete s[k] })
  })
  afterEach(() => {
    delete process.env.FEATURE_PHASE_291
    vi.useRealTimers()
  })

  it("holds a released handle for its previous owner", async () => {
    expect((await saveProfileHandle(alice, "nova")).ok).toBe(true)
    expect((await saveProfileHandle(alice, "nova-studio")).ok).toBe(true)

    const takeover = await saveProfileHandle(mallory, "nova")
    expect(takeover).toMatchObject({ ok: false, code: "HANDLE_HELD" })
    expect(takeover.ok === false && takeover.availableAt).toBeGreaterThan(Date.now() + HANDLE_RELEASE_HOLD_MS - 60_000)
    expect(getSecurityCounter("profile_handle_takeover_blocked")).toBe(1)

    // The previous owner can take it back at any time.
    expect((await saveProfileHandle(alice, "nova")).ok).toBe(true)
  })

  it("releases the hold after the hold period", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
    await saveProfileHandle(alice, "nova")
    await saveProfileHandle(alice, "nova-studio")
    vi.setSystemTime(NOW + HANDLE_RELEASE_HOLD_MS + 1)
    expect((await saveProfileHandle(mallory, "nova")).ok).toBe(true)
  })

  it("two wallets racing for one fresh handle: exactly one wins", async () => {
    const results = await Promise.all([saveProfileHandle(alice, "orbit"), saveProfileHandle(mallory, "orbit")])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.find((r) => !r.ok)).toMatchObject({ code: "HANDLE_TAKEN" })
  })

  it("without the flag, behavior is unchanged (no hold)", async () => {
    delete process.env.FEATURE_PHASE_291
    await saveProfileHandle(alice, "nova")
    await saveProfileHandle(alice, "nova-studio")
    expect((await saveProfileHandle(mallory, "nova")).ok).toBe(true)
  })
})

describe("GET /api/profile?include=trust (spike 517)", () => {
  afterEach(() => {
    delete process.env.FEATURE_PHASE_291
    vi.doUnmock("@/lib/artist-attestation")
    vi.doUnmock("@/lib/profile-store")
    vi.resetModules()
  })

  async function loadRoute(onchain: () => Promise<string>, profileFails = false) {
    vi.resetModules()
    vi.doMock("@/lib/artist-attestation", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/artist-attestation")>()),
      getVerifiedArtistBadge: async () => badge,
      checkOnChainArtistAttestation: onchain,
    }))
    if (profileFails) {
      vi.doMock("@/lib/profile-store", async (importOriginal) => ({
        ...(await importOriginal<typeof import("@/lib/profile-store")>()),
        getProfile: async () => { throw new Error("EIO") },
      }))
    }
    const { GET } = await import("@/app/api/profile/route")
    const { NextRequest } = await import("next/server")
    return (headers: Record<string, string> = {}) =>
      GET(new NextRequest(`http://localhost/api/profile?wallet=${WALLET}&include=trust`, { headers }))
  }

  it("serves the bundle with an ETag and answers 304 on a matching If-None-Match", async () => {
    process.env.FEATURE_PHASE_291 = "1"
    const get = await loadRoute(async () => "verified")
    const first = await get()
    expect(first.status).toBe(200)
    const body = await first.json()
    expect(body.trust.artist.level).toBe("verified_artist")
    const etag = first.headers.get("etag")!
    expect(first.headers.get("cache-control")).toBe("private, no-cache")
    expect((await get({ "if-none-match": etag })).status).toBe(304)
  })

  it("marks a degraded bundle no-store", async () => {
    process.env.FEATURE_PHASE_291 = "1"
    const get = await loadRoute(async () => "unavailable")
    const res = await get()
    expect(res.headers.get("cache-control")).toBe("private, no-store")
    expect((await res.json()).trust.degraded).toBe(true)
  })

  it("answers 503 with Retry-After when a required source fails", async () => {
    process.env.FEATURE_PHASE_291 = "1"
    const get = await loadRoute(async () => "verified", true)
    const res = await get()
    expect(res.status).toBe(503)
    expect(res.headers.get("retry-after")).toBe("5")
    expect(await res.json()).toMatchObject({ code: "TRUST_SOURCE_UNAVAILABLE", source: "profile" })
  })

  it("ignores include=trust when phase-291 is off", async () => {
    const get = await loadRoute(async () => "verified")
    const body = await (await get()).json()
    expect(body.trust).toBeUndefined()
    expect(body).toHaveProperty("profile")
  })
})

describe("on-chain attestation cache (spike 517)", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.doUnmock("@stellar/stellar-sdk")
    vi.doUnmock("@/lib/phase-protocol")
    vi.resetModules()
  })

  it("re-checks an RPC failure after 15s instead of caching it for 5 minutes", async () => {
    vi.resetModules()
    let rpcCalls = 0
    vi.doMock("@stellar/stellar-sdk", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>()
      class FailingServer {
        async getAccount() {
          rpcCalls += 1
          throw new Error("ECONNREFUSED")
        }
      }
      return { ...actual, rpc: { ...actual.rpc, Server: FailingServer } }
    })
    vi.doMock("@/lib/phase-protocol", () => ({ phaseProtocolContractIdForServer: () => "CCONTRACT" }))
    const { checkOnChainArtistAttestation, __resetArtistAttestationCacheForTests } = await import("@/lib/artist-attestation")
    __resetArtistAttestationCacheForTests()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)

    expect(await checkOnChainArtistAttestation(WALLET)).toBe("unavailable")
    expect(await checkOnChainArtistAttestation(WALLET)).toBe("unavailable")
    expect(rpcCalls).toBe(1) // a burst is still coalesced

    vi.setSystemTime(NOW + 16_000)
    await checkOnChainArtistAttestation(WALLET)
    expect(rpcCalls).toBe(2)
  })
})
