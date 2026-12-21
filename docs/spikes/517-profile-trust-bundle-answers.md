# Spike 517 — Decentralized identity plus profile trust bundle: spike answers

> Issue #382 | Flag: `phase-291` (default off) | Status: first slice implemented

## What shipped

| Piece | Where | Flag |
|---|---|---|
| Trust bundle (identity, avatar provenance, artist level, warnings, per-source status) | `lib/profile-trust-bundle.ts`, `GET /api/profile?wallet=G…&include=trust` | `phase-291` |
| Degrade-vs-deny policy per source | `buildProfileTrustBundle` | `phase-291` |
| Strong `ETag` + `If-None-Match` → 304; degraded answers `no-store` | `app/api/profile/route.ts` | `phase-291` |
| Released-handle hold (30 days) against handle takeover | `saveProfileHandle` in `lib/profile-store.ts`, `profileHandleHolds` sidecar, `409 HANDLE_HELD` in `app/api/artist-profile/route.ts` | `phase-291` |
| RPC failure cached 15 s instead of 5 min in `checkOnChainArtistAttestation` | `lib/artist-attestation.ts` | always (bug fix) |
| Closed counters `profile_trust_bundle_{served,degraded,denied}`, `profile_handle_takeover_blocked` | `lib/security-counters.ts` | — |

Tests: `tests/profile-trust-bundle.test.ts` (18).

## Q1 — Minimal closed loop and what can fail it

```
artist claims handle (POST /api/artist-profile) → admin attests on-chain (attest_artist)
  → badge issued (lib/artist-attestation.ts) → GET /api/profile?include=trust
  → artist.level = verified_artist, ETag returned → viewer revalidates → 304
```

| Source | Failure | Policy |
|---|---|---|
| `profileSocials` sidecar | read error / corrupt JSON | **deny**: 503 `TRUST_SOURCE_UNAVAILABLE` + `Retry-After: 5` |
| `artistProfiles` (handle) | read error | **deny** |
| verified-artist badge store | read error | **deny** |
| `is_artist_attested` simulation | RPC down, slow (> 2.5 s) | **degrade**: `degraded: true`, `artist.level = verified_artist_unconfirmed`, `no-store` |

A local store failing is denied because a bundle with a hole there reads as
"no badge" / "no handle" — a false negative that looks authoritative. The
chain is the trust anchor for the badge, so its absence is reported as
`unavailable`, never as verified and never as revoked.

## Q2 — Replay / idempotency per write

| Write | Guard |
|---|---|
| Handle claim | uniqueness checked inside the `artistProfiles` lock (existing); the hold sidecar is updated inside the same critical section, so a rename and a takeover attempt cannot interleave |
| Badge issue / revoke | unchanged (admin-only, chain-gated) |
| Trust bundle | read-only; `ETag` is a content hash, so retries are idempotent |

## Q3 — Contract-ID drift, issuer rotation, gateway failover

- **Contract drift / attestation revoked on chain**: the badge is a cache; a
  badge the chain answers `not_attested` for becomes `attestation_mismatch`
  and is not shown as verified.
- **RPC failover**: an RPC error used to be cached for the full 5-minute TTL,
  making every artist "unverified" for 5 minutes after a blip; it is now
  cached 15 s (always on).
- **Avatar gateway**: `ipfs://` avatars are reported as content-addressed;
  `http(s)` avatars are reported as `external_url` without echoing the URL —
  its content is not part of the trust claim.

## Q4 — 409 / 412 / 429 / 503 taxonomy

| Status | When | Body / headers | UI recovery |
|---|---|---|---|
| `304` | `If-None-Match` matches | `ETag` | keep the cached bundle |
| `409 HANDLE_TAKEN` | another wallet holds the handle | — | pick another handle (input kept) |
| `409 HANDLE_HELD` | handle released by another wallet < 30 days ago | `available_at` (ISO) | show when it frees up |
| `503 TRUST_SOURCE_UNAVAILABLE` | a required local store failed | `Retry-After: 5`, `source` | retry; do not render a partial profile |

## Q5 — Migration and rollback

No migration. New sidecar `profile-handle-holds.json` is additive. Rollback:
unset `phase-291`, restart — `include=trust` is ignored, handle claims stop
reading the hold file, which stays inert on disk.

## Files from the issue list ruled out of this slice

| File | Why not changed |
|---|---|
| `app/api/profile/request-change`, `lib/profile-2fa.ts` | 2FA state is per-session and must not be exposed in a public bundle |
| `app/api/profile/avatar`, `follow`, `follow-graph`, `search`, `lib/follow-store.ts` | follow/suggestion data is not a trust signal; avatar pinning already verifies checksums (phase-117) |
| `app/api/artist-badge`, `app/api/freighter/sep50-check` | issuance is unchanged; SEP-50 checks are per-token, not per-profile |
| `lib/market-store.ts` (block list) | viewer-relative block status needs an authenticated viewer (SEP-10); putting it in an unauthenticated bundle would leak who blocked whom |
| `lib/cost-attribution-ledger.ts`, `lib/viewer-signature.ts`, `components/profile-panel.tsx`, `components/artist-alias-control.tsx` | no change needed for the read path; UI adoption is a follow-up |

## Not done here

- End-to-end testnet proof with tx hashes (needs a funded admin key to run
  `attest_artist`); the route is covered with the RPC mocked.
- Cross-instance consistency of the sidecars (single-instance scope, §5.4).
